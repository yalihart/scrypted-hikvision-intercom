/**
 * RTP bridge used when a ringing INVITE is answered.
 *
 * Outbound talk audio is packetized by the plugin, not by FFmpeg: FFmpeg
 * (when a mic is attached) writes raw PCMU to stdout, and a 20 ms pacer
 * sends 160-byte frames from the UDP port advertised in our 200 OK
 * (symmetric RTP). One SSRC and a continuous sequence/timestamp last for
 * the whole call, including mute and mic re-attach. With no mic input the
 * pacer inserts µ-law silence; no silence-FFmpeg process is started.
 * The offered media destination must equal the registrar IP; after the
 * first inbound packet we send to the panel's actual source port. RTCP
 * SR/RR is sent on the RTP port + 1.
 *
 * The HomeKit camera view stays on doorbell RTSP. Inbound SIP audio and
 * H.264 can still be forwarded to a loopback SDP for diagnostics via
 * createPlaybackInput, but getVideoStream does not switch to it.
 */

import { type Socket } from 'node:dgram';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    buildAnswerSdp,
    mediaDestinationAllowed,
    offerDestinations,
    offerRtcpPort,
    parseSdp,
    selectAudio,
    selectVideo,
    type SdpSession,
} from './sdp';
import {
    g711FrameBytes,
    parseSipPtimeMs,
    silenceByte,
    sipEncoding,
    type SipCodec,
    type SipEncoding,
} from './media-options';
import { stopFfmpegChildren } from './ffmpeg-process';
import type { SipLogger } from './types';
import { formatLog } from '../log';
import {
    bindRtpRtcpPair,
    bindUdpPort,
    buildRtcpSenderReport,
    closeUdpSocket,
    learnRtpDestination,
    parseRtpHeader,
    PcmuRtpPacer,
    RtpPacketizer,
    type RtpEndpoint,
} from './rtp-packetizer';

export { bindUdpPort, bindRtpRtcpPair, closeUdpSocket } from './rtp-packetizer';

export interface FfmpegInputLike {
    inputArguments?: string[];
    mediaStreamOptions?: {
        id?: string;
        name?: string;
        container?: string;
        video?: { codec?: string };
        audio?: { codec?: string };
    };
}

export interface RtpBridgeOptions {
    localIp: string;
    ffmpegPath: string;
    input: FfmpegInputLike;
    /** Only this IPv4 may appear in the offer's c= / media destination. */
    allowedDestIp: string;
    originId?: string;
    logger?: SipLogger;
    spawnFn?: typeof spawn;
    /** When false, only bind ports and build SDP (signaling-only answer). Default true. */
    sendAudio?: boolean;
    audioDirection?: 'sendrecv' | 'sendonly' | 'recvonly' | 'inactive';
    /** Override the 5 s RTCP interval (tests). */
    rtcpIntervalMs?: number;
    /** Preferred G.711 when the offer lists both. Default PCMU. */
    preferredCodec?: SipCodec | SipEncoding;
    /** Packetization time (10/20/30/40). Default 20. */
    ptimeMs?: number;
    /** Send RTCP SR/RR on rtp+1. Default true. */
    rtcpEnabled?: boolean;
    /** Learn the panel RTP source from inbound packets. Default true. */
    learnSource?: boolean;
}

export interface StartedBridge {
    answerSdp: string;
    audio: {
        encoding: 'pcmu' | 'pcma';
        payload: number;
        localPort: number;
        remotePort?: number;
        rtcpPort?: number;
        ssrc?: number;
    };
    stats(): {
        inboundAudio: number;
        inboundVideo: number;
        outboundAudio: number;
        outboundRtcp: number;
        lastInboundFrom?: string;
        learnedRemote?: string;
    };
    video?: { localPort: number; remotePort?: number };
    /** Fresh FFmpeg input that remuxes inbound SIP RTP for a diagnostic view. */
    createPlaybackInput(): Promise<FfmpegInputLike>;
    /** Attach or detach the mic encoder; the RTP session (SSRC/seq/ts) is kept. */
    replaceSendInput(input: FfmpegInputLike): Promise<void>;
    /** Push raw G.711 bytes directly into the 20 ms RTP pacer (no extra ffmpeg). */
    pushAudio(chunk: Uint8Array): void;
    /** Pids of send FFmpeg processes that have not yet exited. */
    pids(): number[];
    stop(): Promise<void>;
}

/** ffmpeg args that encode intercom audio as raw 8 kHz G.711 on stdout. */
export function audioEncodeArguments(inputArguments: string[], encoding: SipEncoding = 'pcmu'): string[] {
    const alaw = encoding === 'pcma';
    return [
        ...inputArguments,
        '-vn',
        '-sn',
        '-dn',
        '-acodec',
        alaw ? 'pcm_alaw' : 'pcm_mulaw',
        '-ar',
        '8000',
        '-ac',
        '1',
        '-f',
        alaw ? 'alaw' : 'mulaw',
        'pipe:1',
    ];
}

/**
 * Loopback SDP that describes inbound SIP audio (and optional H.264 video) for
 * a Scrypted FFmpeg input. Does not copy the offer's origin line.
 */
export function buildReceiveSdp(opts: {
    audio: { port: number; payload: number; rtpmap: string };
    video?: { port: number; payload: number; fmtp?: string };
}): string {
    const lines = [
        'v=0',
        'o=- 0 0 IN IP4 127.0.0.1',
        's=SIP receive',
        'c=IN IP4 127.0.0.1',
        't=0 0',
        `m=audio ${opts.audio.port} RTP/AVP ${opts.audio.payload}`,
        `a=rtpmap:${opts.audio.rtpmap}`,
        'a=recvonly',
    ];
    if (opts.video) {
        lines.push(`m=video ${opts.video.port} RTP/AVP ${opts.video.payload}`);
        lines.push(`a=rtpmap:${opts.video.payload} H264/90000`);
        if (opts.video.fmtp) lines.push(`a=fmtp:${opts.video.payload} ${opts.video.fmtp}`);
        lines.push('a=recvonly');
    }
    return lines.join('\r\n') + '\r\n';
}

/** Bind, read the port, and close so FFmpeg can bind the same port a moment later. */
export async function reserveThenReleasePort(address = '127.0.0.1'): Promise<number> {
    const bound = await bindUdpPort(address);
    const port = bound.port;
    await closeUdpSocket(bound.socket);
    return port;
}

/** An even loopback port so FFmpeg can use port+1 for RTCP. */
export async function reserveEvenLoopbackPort(): Promise<number> {
    for (let i = 0; i < 30; i++) {
        const port = await reserveThenReleasePort();
        if (port % 2 === 0 && port + 1 <= 65535) return port;
    }
    return reserveThenReleasePort();
}

function ignoreSocketErrors(socket: Socket, logger?: SipLogger): void {
    socket.on('error', (err) => {
        logger?.debug?.(`rtp socket: ${String(err)}`);
    });
}

/** The loopback audio port advertised in a SIP playback FFmpeg input, if any. */
export function playbackAudioPortFromInput(input: FfmpegInputLike): number | undefined {
    const args = input.inputArguments ?? [];
    const index = args.indexOf('-i');
    const sdpPath = index >= 0 ? args[index + 1] : undefined;
    if (!sdpPath || !sdpPath.endsWith('.sdp')) return undefined;
    let sdp: string;
    try {
        sdp = fs.readFileSync(sdpPath, 'utf8');
    } catch {
        return undefined;
    }
    const match = /^m=audio (\d+)/m.exec(sdp);
    if (!match) return undefined;
    const port = parseInt(match[1], 10);
    return Number.isInteger(port) && port > 0 ? port : undefined;
}

/**
 * Allocates ports, builds the answer SDP, and starts the PCMU pacer.
 * Video is recvonly: a UDP socket is held so the advertised port is real, and
 * inbound packets can be forwarded to a loopback SDP for diagnostics.
 */
export async function startRtpBridge(offer: SdpSession | string, options: RtpBridgeOptions): Promise<StartedBridge> {
    const session = typeof offer === 'string' ? parseSdp(offer) : offer;
    const preferred = sipEncoding(options.preferredCodec ?? 'pcmu');
    const ptimeMs = parseSipPtimeMs(options.ptimeMs);
    const rtcpEnabled = options.rtcpEnabled !== false;
    const learnSource = options.learnSource !== false;
    const audio = selectAudio(session, preferred);
    if (!audio) throw new Error('no G.711 (PCMU/PCMA) in the SDP offer');
    const videoChoice = selectVideo(session);
    const dest = offerDestinations(session);
    let audioRtp: { port: number; socket: Socket };
    let audioRtcp: { port: number; socket: Socket } | undefined;
    try {
        const pair = await bindRtpRtcpPair(options.localIp);
        audioRtp = pair.rtp;
        audioRtcp = pair.rtcp;
    } catch (e) {
        throw new Error(`could not bind RTP/RTCP: ${String(e)}`);
    }
    let videoBind: { port: number; socket: Socket } | undefined;
    try {
        videoBind = await bindUdpPort(options.localIp);
    } catch {
        videoBind = undefined;
    }
    const answerSdp = buildAnswerSdp(session, {
        originId: options.originId ?? 'Scrypted',
        localIp: options.localIp,
        audioPort: audioRtp.port,
        videoPort: videoBind?.port,
        audioDirection: options.audioDirection,
        preferredAudio: preferred,
        ptimeMs,
    });
    if (!answerSdp) {
        await closeUdpSocket(audioRtp.socket);
        if (audioRtcp) await closeUdpSocket(audioRtcp.socket);
        if (videoBind) await closeUdpSocket(videoBind.socket);
        throw new Error('could not build answer SDP');
    }

    if (!dest.ip || !dest.audioPort || !mediaDestinationAllowed(dest.ip, dest.audioPort, options.allowedDestIp)) {
        await closeUdpSocket(audioRtp.socket);
        if (audioRtcp) await closeUdpSocket(audioRtcp.socket);
        if (videoBind) await closeUdpSocket(videoBind.socket);
        throw new Error('SDP media destination is not the registrar');
    }

    ignoreSocketErrors(audioRtp.socket, options.logger);
    if (audioRtcp) ignoreSocketErrors(audioRtcp.socket, options.logger);
    if (videoBind) ignoreSocketErrors(videoBind.socket, options.logger);

    const offerIp = dest.ip;
    const offerAudioPort = dest.audioPort;
    const remoteAudio: RtpEndpoint = { host: offerIp, port: offerAudioPort };
    const offeredRtcp = offerRtcpPort(session);
    const remoteRtcp: RtpEndpoint = {
        host: offerIp,
        port: offeredRtcp ?? offerAudioPort + 1,
    };
    let learnedRemote: RtpEndpoint | undefined;

    const stats = {
        inboundAudio: 0,
        inboundVideo: 0,
        outboundAudio: 0,
        outboundRtcp: 0,
        lastInboundFrom: undefined as string | undefined,
        learnedRemote: undefined as string | undefined,
    };
    const forward = { audioPort: 0, videoPort: 0 };
    const inbound = { ssrc: 0, highestSeq: 0, received: 0 };

    const payloadType = audio.payload;
    const frameBytes = g711FrameBytes(ptimeMs);
    const packetizer = new RtpPacketizer({ payloadType, frameSamples: frameBytes });
    const sendAudio = options.sendAudio !== false;
    const pacer = new PcmuRtpPacer(
        packetizer,
        (packet) => {
            stats.outboundAudio += 1;
            audioRtp.socket.send(packet, remoteAudio.port, remoteAudio.host, () => undefined);
        },
        {
            ptimeMs,
            frameBytes,
            silenceByte: silenceByte(audio.encoding),
        },
    );

    audioRtp.socket.on('message', (msg, rinfo) => {
        // Count, learn, and forward only from the registrar (or the
        // already-learned same-host source). Foreign senders are dropped.
        if (rinfo.address !== options.allowedDestIp) return;
        const header = parseRtpHeader(msg);
        if (!header) return;
        stats.inboundAudio += 1;
        stats.lastInboundFrom = `${rinfo.address}:${rinfo.port}`;
        // Learn the panel's RTP source only from the negotiated audio
        // payload (PCMU, often 0). An RTCP SR/RR that lands on the RTP
        // port has PT 72–76 after the 7-bit mask and must not retarget
        // outbound audio to the RTCP port.
        const learned =
            learnSource && header.payloadType === payloadType
                ? learnRtpDestination(remoteAudio, rinfo, options.allowedDestIp)
                : undefined;
        if (learned) {
            remoteAudio.host = learned.host;
            remoteAudio.port = learned.port;
            learnedRemote = learned;
            stats.learnedRemote = `${learned.host}:${learned.port}`;
            // If RTCP has not been learned yet, keep it on the new RTP port + 1.
            if (remoteRtcp.host === offerIp && offeredRtcp === offerAudioPort + 1) {
                remoteRtcp.host = learned.host;
                remoteRtcp.port = learned.port + 1;
            }
            options.logger?.info?.(
                formatLog('rtp', 'learned source', {
                    host: learned.host,
                    port: learned.port,
                    ssrc: header.ssrc,
                    seq: header.sequence,
                }),
            );
        }
        inbound.ssrc = header.ssrc;
        inbound.highestSeq = header.sequence;
        inbound.received += 1;
        if (!forward.audioPort) return;
        audioRtp.socket.send(msg, forward.audioPort, '127.0.0.1', () => undefined);
    });
    audioRtcp?.socket.on('message', (_msg, rinfo) => {
        if (rinfo.address !== options.allowedDestIp) return;
        const learned = learnRtpDestination(remoteRtcp, rinfo, options.allowedDestIp);
        if (learned) {
            remoteRtcp.host = learned.host;
            remoteRtcp.port = learned.port;
        }
    });
    videoBind?.socket.on('message', (msg, rinfo) => {
        if (rinfo.address !== options.allowedDestIp) return;
        stats.inboundVideo += 1;
        stats.lastInboundFrom = `${rinfo.address}:${rinfo.port}`;
        if (!forward.videoPort) return;
        videoBind!.socket.send(msg, forward.videoPort, '127.0.0.1', () => undefined);
    });

    const playbackFiles: string[] = [];
    const children: ChildProcess[] = [];
    let cachedPlayback: FfmpegInputLike | undefined;
    let rtcpTimer: ReturnType<typeof setInterval> | undefined;
    let stopped = false;
    let sendOp: Promise<void> = Promise.resolve();

    const sendRtcp = () => {
        if (!rtcpEnabled || !audioRtcp || !sendAudio) return;
        const packet = buildRtcpSenderReport({
            ssrc: packetizer.ssrc,
            ntpMs: Date.now(),
            rtpTimestamp: pacer.lastRtpTimestamp || packetizer.rtpTimestamp,
            packetsSent: pacer.packetsSent,
            octetsSent: pacer.octetsSent,
            report: inbound.received > 0 ? { ssrc: inbound.ssrc, highestSeq: inbound.highestSeq } : undefined,
        });
        stats.outboundRtcp += 1;
        audioRtcp.socket.send(packet, remoteRtcp.port, remoteRtcp.host, () => undefined);
    };

    const dropChild = (child: ChildProcess) => {
        const index = children.indexOf(child);
        if (index >= 0) children.splice(index, 1);
    };

    const startSend = (input: FfmpegInputLike) => {
        if (stopped || !sendAudio) return;
        const inputArgs = input.inputArguments ?? [];
        if (inputArgs.length === 0) return;
        const args = audioEncodeArguments(inputArgs, audio.encoding);
        let child: ChildProcess;
        try {
            child = (options.spawnFn ?? spawn)(options.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) {
            options.logger?.warn?.(`talk encode ffmpeg spawn failed: ${String(e)}`);
            return;
        }
        const killQuietly = () => {
            try {
                child.kill('SIGKILL');
            } catch {
                // already gone
            }
        };
        child.on?.('error', (err: Error) => {
            options.logger?.warn?.(`talk encode ffmpeg failed: ${err.message}`);
            dropChild(child);
            killQuietly();
        });
        child.stdout?.on('data', (chunk: Buffer) => {
            pacer.push(chunk);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            options.logger?.debug?.(`ffmpeg: ${chunk.toString('utf8').trim().slice(0, 200)}`);
        });
        child.on?.('exit', (code, signal) => {
            if (code || signal) {
                options.logger?.debug?.(`talk encode ffmpeg exited code=${code} signal=${signal}`);
            }
        });
        if (stopped) {
            killQuietly();
            return;
        }
        children.push(child);
    };

    if (sendAudio) {
        pacer.start();
        startSend(options.input);
        if (rtcpEnabled) {
            sendRtcp();
            const interval = options.rtcpIntervalMs ?? 5000;
            rtcpTimer = setInterval(sendRtcp, interval);
        }
    }

    const livePids = (): number[] =>
        children.map((child) => child.pid).filter((pid): pid is number => typeof pid === 'number' && pid > 0);

    const stopSend = async () => {
        const running = children.splice(0);
        const { alive } = await stopFfmpegChildren(running);
        if (alive.length) {
            children.push(...alive);
            options.logger?.warn?.(
                `talkback ffmpeg still running after SIGKILL: ${alive.map((c) => c.pid).join(', ')}`,
            );
        }
    };

    const createPlaybackInput = async (): Promise<FfmpegInputLike> => {
        if (cachedPlayback) return cachedPlayback;
        const audioPort = await reserveEvenLoopbackPort();
        let videoPort: number | undefined;
        if (videoBind && videoChoice) videoPort = await reserveEvenLoopbackPort();
        forward.audioPort = audioPort;
        forward.videoPort = videoPort ?? 0;
        const sdp = buildReceiveSdp({
            audio: { port: audioPort, payload: audio.payload, rtpmap: audio.rtpmap },
            video:
                videoPort && videoChoice
                    ? { port: videoPort, payload: videoChoice.payload, fmtp: videoChoice.fmtp }
                    : undefined,
        });
        const sdpPath = path.join(os.tmpdir(), `hik-sip-recv-${process.pid}-${Date.now()}-${audioPort}.sdp`);
        await fs.promises.writeFile(sdpPath, sdp, 'utf8');
        playbackFiles.push(sdpPath);
        const result: FfmpegInputLike = {
            inputArguments: [
                '-protocol_whitelist',
                'file,udp,rtp,crypto,pipe',
                '-fflags',
                '+genpts',
                '-f',
                'sdp',
                '-i',
                sdpPath,
            ],
            mediaStreamOptions: {
                id: 'sip-call',
                name: 'SIP call',
                container: 'sdp',
                video: videoPort && videoChoice ? { codec: 'h264' } : undefined,
                audio: { codec: 'pcm_mulaw' },
            },
        };
        cachedPlayback = result;
        return result;
    };

    const replaceSendInput = (input: FfmpegInputLike): Promise<void> => {
        const next = sendOp.then(async () => {
            if (stopped) return;
            await stopSend();
            if (stopped) return;
            startSend(input);
        });
        sendOp = next.then(
            () => undefined,
            () => undefined,
        );
        return next;
    };

    const stop = async () => {
        stopped = true;
        pacer.stop();
        if (rtcpTimer) {
            clearInterval(rtcpTimer);
            rtcpTimer = undefined;
        }
        await sendOp.catch(() => undefined);
        await stopSend();
        await closeUdpSocket(audioRtp.socket);
        if (audioRtcp) await closeUdpSocket(audioRtcp.socket);
        if (videoBind) await closeUdpSocket(videoBind.socket);
        cachedPlayback = undefined;
        for (const file of playbackFiles.splice(0)) {
            await fs.promises.unlink(file).catch(() => undefined);
        }
        options.logger?.info?.(
            formatLog('rtp', 'bridge stopped', {
                in: stats.inboundAudio,
                out: stats.outboundAudio,
                rtcp: stats.outboundRtcp,
                lastFrom: stats.lastInboundFrom,
                learned: learnedRemote ? `${learnedRemote.host}:${learnedRemote.port}` : undefined,
                videoIn: stats.inboundVideo,
                ssrc: packetizer.ssrc,
                seq: packetizer.sequenceNumber,
                ts: packetizer.rtpTimestamp,
            }),
        );
    };

    return {
        answerSdp,
        audio: {
            encoding: audio.encoding,
            payload: audio.payload,
            localPort: audioRtp.port,
            remotePort: dest.audioPort,
            rtcpPort: audioRtcp?.port,
            ssrc: packetizer.ssrc,
        },
        video: videoBind ? { localPort: videoBind.port, remotePort: dest.videoPort } : undefined,
        stats: () => ({ ...stats }),
        createPlaybackInput,
        replaceSendInput,
        pushAudio: (chunk: Uint8Array) => {
            if (stopped || !sendAudio || chunk.length === 0) return;
            pacer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        },
        pids: livePids,
        stop,
    };
}
