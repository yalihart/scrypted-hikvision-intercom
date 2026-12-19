/**
 * LAN WebRTC session manager for the local API (/api/v1/webrtc/sessions).
 *
 * Uses pure-TypeScript werift (zero native addons) for single-connection
 * H.264 video passthrough + bidirectional PCMU/Opus audio with full ICE
 * (non-trickle, no STUN/TURN, bounded UDP port range).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, type RtpPacket } from 'werift';
import { apiError } from './errors';
import type { MediaHub, MediaHubSubscription } from './media-hub';
import type {
    ApiActor,
    TalkStatus,
    WebRtcAudioMode,
    WebRtcSessionRequest,
    WebRtcSessionResponse,
    WebRtcVideoStream,
} from './types';

export const DEFAULT_MAX_WEBRTC_SESSIONS = 4;
export const DEFAULT_ICE_PORT_MIN = 40000;
export const DEFAULT_ICE_PORT_MAX = 40099;
const ICE_GATHER_TIMEOUT_MS = 2_000;

export interface WebRtcLogger {
    info(message: string): void;
    warn(message: string): void;
}

export interface WebRtcTalkHooks {
    /**
     * Requests the single-owner talk lease for a sendrecv session.
     * Must throw ApiError(409, 'talk_busy', ..., { owner }) if busy.
     */
    beginTalk(sessionId: string, actor: ApiActor): Promise<TalkStatus>;
    /** Called with raw 8 kHz mono G.711 mu-law audio frames from the client mic. */
    onUplinkPcmu(sessionId: string, chunk: Uint8Array): void;
    /** Releases any talk lease held by this session. */
    endTalk(sessionId: string, reason: string): Promise<void> | void;
    /** Current talk status (used for recvonly session responses). */
    talkStatus(): TalkStatus;
    /** Called when a WebRTC session opens (e.g. register SipCallSession viewer). */
    onSessionOpened?(sessionId: string): void;
    /** Called when a WebRTC session closes (e.g. release SipCallSession viewer). */
    onSessionClosed?(sessionId: string): void;
}

export interface WebRtcManagerOptions {
    hub: MediaHub;
    talk: WebRtcTalkHooks;
    ffmpegPath: () => Promise<string>;
    logger: WebRtcLogger;
    maxSessions?: number;
    icePortRange?: [number, number];
}

interface OpusDecoder {
    pushRtp(packet: Buffer): void;
    stop(): void;
}

interface ActiveSession {
    id: string;
    tokenId?: string;
    video: WebRtcVideoStream;
    audio: WebRtcAudioMode;
    pc: RTCPeerConnection;
    subscription: MediaHubSubscription;
    talkActive: boolean;
    talkMuted: boolean;
    opusDecoder?: OpusDecoder;
    closed: boolean;
}

function newSessionId(): string {
    return `rtc_${randomBytes(8).toString('hex')}`;
}

function normalizeIcePortRange(range?: [number, number]): [number, number] {
    if (!range) return [DEFAULT_ICE_PORT_MIN, DEFAULT_ICE_PORT_MAX];
    const min = Math.max(1024, Math.min(65534, Math.floor(range[0])));
    const max = Math.max(min + 1, Math.min(65535, Math.floor(range[1])));
    return [min, max];
}

async function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = ICE_GATHER_TIMEOUT_MS): Promise<void> {
    if (pc.iceGatheringState === 'complete') return;
    await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
            unsub.unSubscribe();
            resolve();
        }, timeoutMs);
        const unsub = pc.iceGatheringStateChange.subscribe((state) => {
            if (state === 'complete') {
                clearTimeout(timer);
                unsub.unSubscribe();
                resolve();
            }
        });
    });
}

function bindLoopbackUdp(): Promise<{ socket: Socket; port: number }> {
    return new Promise((resolve, reject) => {
        const socket = createSocket('udp4');
        socket.once('error', (err) => {
            socket.close();
            reject(err);
        });
        socket.bind(0, '127.0.0.1', () => {
            const addr = socket.address();
            resolve({ socket, port: typeof addr === 'object' ? addr.port : 0 });
        });
    });
}

/**
 * Audio-only Opus RTP -> raw 8 kHz mono PCMU decoder using ffmpeg.
 * Only spawned when a WebRTC client sends Opus instead of PCMU.
 */
async function startOpusToPcmuDecoder(
    ffmpegPath: string,
    payloadType: number,
    onPcmu: (chunk: Buffer) => void,
    logger: WebRtcLogger,
): Promise<OpusDecoder> {
    const reserve = await bindLoopbackUdp();
    const listenPort = reserve.port;
    await new Promise<void>((resolve) => reserve.socket.close(() => resolve()));

    const sdpPath = path.join(os.tmpdir(), `hik-webrtc-opus-${process.pid}-${Date.now()}-${listenPort}.sdp`);
    const sdp =
        [
            'v=0',
            'o=- 0 0 IN IP4 127.0.0.1',
            's=WebRTC Opus uplink',
            'c=IN IP4 127.0.0.1',
            't=0 0',
            `m=audio ${listenPort} RTP/AVP ${payloadType}`,
            `a=rtpmap:${payloadType} opus/48000/2`,
            'a=recvonly',
        ].join('\r\n') + '\r\n';
    await fs.promises.writeFile(sdpPath, sdp, 'utf8');

    const sender = createSocket('udp4');
    let stopped = false;
    const child: ChildProcess = spawn(
        ffmpegPath,
        [
            '-hide_banner',
            '-loglevel',
            'error',
            '-protocol_whitelist',
            'file,udp,rtp',
            '-fflags',
            '+nobuffer',
            '-f',
            'sdp',
            '-i',
            sdpPath,
            '-acodec',
            'pcm_mulaw',
            '-ar',
            '8000',
            '-ac',
            '1',
            '-f',
            'mulaw',
            'pipe:1',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    child.stdout?.on('data', (chunk: Buffer) => {
        if (!stopped && chunk.length > 0) onPcmu(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
        const msg = chunk.toString('utf8').trim();
        if (msg) logger.warn(`WebRTC Opus decoder: ${msg.slice(0, 200)}`);
    });
    child.on('error', (err) => {
        logger.warn(`WebRTC Opus decoder failed: ${err.message}`);
    });

    return {
        pushRtp: (packet: Buffer) => {
            if (stopped) return;
            sender.send(packet, listenPort, '127.0.0.1', () => undefined);
        },
        stop: () => {
            if (stopped) return;
            stopped = true;
            try {
                child.kill('SIGKILL');
            } catch {
                // already exited
            }
            try {
                sender.close();
            } catch {
                // already closed
            }
            void fs.promises.unlink(sdpPath).catch(() => undefined);
        },
    };
}

export class WebRtcSessionManager {
    private readonly sessions = new Map<string, ActiveSession>();
    private readonly maxSessions: number;
    private readonly icePortRange: [number, number];

    constructor(private readonly options: WebRtcManagerOptions) {
        this.maxSessions = options.maxSessions ?? DEFAULT_MAX_WEBRTC_SESSIONS;
        this.icePortRange = normalizeIcePortRange(options.icePortRange);
    }

    get sessionCount(): number {
        return this.sessions.size;
    }

    listSessionIds(): string[] {
        return [...this.sessions.keys()];
    }

    async createSession(
        request: WebRtcSessionRequest,
        context: { tokenId?: string; actor: ApiActor },
    ): Promise<WebRtcSessionResponse> {
        if (this.sessions.size >= this.maxSessions) {
            throw apiError(
                429,
                'too_many_sessions',
                `Maximum concurrent WebRTC sessions (${this.maxSessions}) reached`,
            );
        }

        const id = newSessionId();
        const video: WebRtcVideoStream = request.video ?? 'sub';
        const audio: WebRtcAudioMode = request.audio ?? 'recvonly';

        let talkAcquired = false;
        let talkStatus = this.options.talk.talkStatus();
        if (audio === 'sendrecv') {
            talkStatus = await this.options.talk.beginTalk(id, context.actor);
            talkAcquired = true;
        }

        const videoTrack = new MediaStreamTrack({ kind: 'video' });
        const audioTrack = new MediaStreamTrack({ kind: 'audio' });
        let subscription: MediaHubSubscription | undefined;
        let pc: RTCPeerConnection | undefined;

        try {
            subscription = await this.options.hub.subscribe(video, {
                onVideoRtp: (pkt) => {
                    if (!videoTrack.stopped) videoTrack.writeRtp(pkt);
                },
                onAudioRtp: (pkt) => {
                    if (!audioTrack.stopped) audioTrack.writeRtp(pkt);
                },
                onSourceClosed: (reason) => {
                    this.options.logger.warn(`WebRTC session ${id} closing: media source stopped (${reason})`);
                    void this.closeSession(id, 'media source closed');
                },
            });

            pc = new RTCPeerConnection({
                iceServers: [],
                iceUseDefaultStunServer: false,
                iceUseIpv6: false,
                icePortRange: this.icePortRange,
                codecs: {
                    video: [
                        new RTCRtpCodecParameters({
                            mimeType: 'video/H264',
                            clockRate: 90000,
                            payloadType: 96,
                            parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
                        }),
                    ],
                    audio: [
                        new RTCRtpCodecParameters({
                            mimeType: 'audio/PCMU',
                            clockRate: 8000,
                            channels: 1,
                            payloadType: 0,
                        }),
                        new RTCRtpCodecParameters({
                            mimeType: 'audio/opus',
                            clockRate: 48000,
                            channels: 2,
                            payloadType: 111,
                        }),
                    ],
                },
            });

            pc.addTransceiver(videoTrack, { direction: 'sendonly' });
            const audioTx = pc.addTransceiver(audioTrack, {
                direction: audio === 'sendrecv' ? 'sendrecv' : 'sendonly',
            });

            await pc.setRemoteDescription({ type: 'offer', sdp: request.sdp });
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await waitForIceGathering(pc);

            const answerSdp = pc.localDescription?.sdp ?? answer.sdp;
            const session: ActiveSession = {
                id,
                tokenId: context.tokenId,
                video,
                audio,
                pc,
                subscription,
                talkActive: talkAcquired,
                talkMuted: false,
                closed: false,
            };
            this.sessions.set(id, session);

            if (audio === 'sendrecv') {
                let opusStarting = false;
                audioTx.receiver.track.onReceiveRtp.subscribe((rtp: RtpPacket) => {
                    if (session.closed || !session.talkActive || session.talkMuted) return;
                    if (rtp.header.payloadType === 0) {
                        if (rtp.payload.length > 0) {
                            this.options.talk.onUplinkPcmu(id, rtp.payload);
                        }
                        return;
                    }
                    // Opus (or non-PCMU) fallback: audio-only ffmpeg decode to 8 kHz mono PCMU.
                    if (session.opusDecoder) {
                        session.opusDecoder.pushRtp(rtp.serialize());
                        return;
                    }
                    if (opusStarting) return;
                    opusStarting = true;
                    const rawPacket = rtp.serialize();
                    const pt = rtp.header.payloadType;
                    void this.options
                        .ffmpegPath()
                        .then((ff) =>
                            startOpusToPcmuDecoder(
                                ff,
                                pt,
                                (chunk) => {
                                    if (!session.closed && session.talkActive && !session.talkMuted) {
                                        this.options.talk.onUplinkPcmu(id, chunk);
                                    }
                                },
                                this.options.logger,
                            ),
                        )
                        .then((decoder) => {
                            if (session.closed || session.talkMuted) {
                                decoder.stop();
                                return;
                            }
                            session.opusDecoder = decoder;
                            decoder.pushRtp(rawPacket);
                        })
                        .catch((err) => {
                            this.options.logger.warn(`WebRTC Opus fallback failed for ${id}: ${String(err)}`);
                        });
                });
            }

            pc.connectionStateChange.subscribe((state) => {
                if (state === 'failed' || state === 'closed') {
                    void this.closeSession(id, `peer connection ${state}`);
                }
            });

            this.options.talk.onSessionOpened?.(id);
            this.options.logger.info(
                `WebRTC session ${id} created (video=${video}, audio=${audio}, actor=${context.actor.tokenName})`,
            );
            return { id, sdp: answerSdp, talk: talkStatus };
        } catch (err) {
            subscription?.unsubscribe();
            if (pc) await pc.close().catch(() => undefined);
            if (talkAcquired) {
                await Promise.resolve(this.options.talk.endTalk(id, 'session creation failed')).catch(() => undefined);
            }
            if (err instanceof Error && 'status' in err) throw err;
            throw apiError(
                400,
                'validation',
                `Invalid WebRTC offer SDP: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    /** Mutes uplink audio for a session without closing its video stream. */
    muteSession(id: string): void {
        const session = this.sessions.get(id);
        if (!session) return;
        session.talkMuted = true;
        session.talkActive = false;
        session.opusDecoder?.stop();
        session.opusDecoder = undefined;
    }

    async deleteSession(id: string, context: { tokenId?: string; isAdmin: boolean }): Promise<void> {
        const session = this.sessions.get(id);
        if (!session) throw apiError(404, 'not_found', 'WebRTC session not found');
        if (session.tokenId && !context.isAdmin && session.tokenId !== context.tokenId) {
            throw apiError(403, 'forbidden', 'This token does not own that WebRTC session');
        }
        await this.closeSession(id, 'client deleted session');
    }

    async closeSessionsForToken(tokenId: string): Promise<void> {
        const matching = [...this.sessions.values()].filter((s) => s.tokenId === tokenId).map((s) => s.id);
        await Promise.all(matching.map((id) => this.closeSession(id, 'token revoked or rotated')));
    }

    async closeAll(): Promise<void> {
        const ids = [...this.sessions.keys()];
        await Promise.all(ids.map((id) => this.closeSession(id, 'server stopped')));
        await this.options.hub.stopAll();
    }

    private async closeSession(id: string, reason: string): Promise<void> {
        const session = this.sessions.get(id);
        if (!session || session.closed) return;
        session.closed = true;
        this.sessions.delete(id);
        session.opusDecoder?.stop();
        session.opusDecoder = undefined;
        session.subscription.unsubscribe();
        await session.pc.close().catch(() => undefined);
        if (session.talkActive) {
            session.talkActive = false;
            await Promise.resolve(this.options.talk.endTalk(id, reason)).catch(() => undefined);
        }
        this.options.talk.onSessionClosed?.(id);
        this.options.logger.info(`WebRTC session ${id} closed (${reason})`);
    }
}
