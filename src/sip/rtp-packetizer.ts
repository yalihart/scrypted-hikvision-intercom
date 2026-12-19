/**
 * Plugin-owned PCMU RTP for indoor SIP (Asterisk-style).
 *
 * FFmpeg encodes raw µ-law only; this module packetizes 160-byte / 20 ms
 * frames, keeps one SSRC and a continuous sequence/timestamp for the call,
 * inserts silence when the mic is gone, and can learn the panel's RTP
 * source so we send back to it (symmetric RTP). RTCP SR/RR is sent on
 * the RTP port + 1.
 */

import { createSocket, type Socket } from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { VOICE_FRAME_BYTES, VOICE_FRAME_MS } from '../sdk/constants';
import { FramePacer, framesDue, framesToSkip } from '../talk';
import { IPV4_LITERAL, isSafeRtpPort } from './sdp';
import { g711FrameBytes, PCMU_SILENCE } from './media-options';

export const RTP_HEADER_BYTES = 12;
export const PCMU_PAYLOAD_TYPE = 0;
export const PCMU_FRAME_SAMPLES = VOICE_FRAME_BYTES;
export const PCMU_FRAME_BYTES = VOICE_FRAME_BYTES;
export const PCMU_PTIME_MS = VOICE_FRAME_MS;
export const PCMU_CLOCK_RATE = 8000;
export const RTCP_SR = 200;
export const RTCP_RR = 201;
/** NTP epoch is 1900-01-01; Unix is 1970-01-01. */
const NTP_UNIX_EPOCH_DELTA = 2208988800;
const RTP_VERSION = 2;

export interface RtpHeader {
    version: number;
    marker: boolean;
    payloadType: number;
    sequence: number;
    timestamp: number;
    ssrc: number;
}

export interface RtpEndpoint {
    host: string;
    port: number;
}

export interface PackedRtp {
    packet: Buffer;
    header: RtpHeader;
}

function randomUInt32(): number {
    const n = randomBytes(4).readUInt32BE(0);
    return n === 0 ? 1 : n;
}

function randomUInt16(): number {
    return randomBytes(2).readUInt16BE(0);
}

/** Builds a 12-byte RTP header plus payload (no CSRC, no extension). */
export function packRtp(opts: {
    marker?: boolean;
    payloadType: number;
    sequence: number;
    timestamp: number;
    ssrc: number;
    payload: Uint8Array;
}): Buffer {
    const header = Buffer.alloc(RTP_HEADER_BYTES);
    header[0] = RTP_VERSION << 6;
    header[1] = (opts.marker ? 0x80 : 0) | (opts.payloadType & 0x7f);
    header.writeUInt16BE(opts.sequence & 0xffff, 2);
    header.writeUInt32BE(opts.timestamp >>> 0, 4);
    header.writeUInt32BE(opts.ssrc >>> 0, 8);
    return Buffer.concat([header, Buffer.from(opts.payload)]);
}

/** Parses a fixed 12-byte RTP header. Returns undefined when the packet is too short or not V=2. */
export function parseRtpHeader(packet: Uint8Array): RtpHeader | undefined {
    if (packet.length < RTP_HEADER_BYTES) return undefined;
    const version = packet[0] >> 6;
    if (version !== RTP_VERSION) return undefined;
    return {
        version,
        marker: (packet[1] & 0x80) !== 0,
        payloadType: packet[1] & 0x7f,
        sequence: (packet[2] << 8) | packet[3],
        timestamp: readUInt32(packet, 4),
        ssrc: readUInt32(packet, 8),
    };
}

function readUInt32(buf: Uint8Array, offset: number): number {
    return ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0;
}

/**
 * One RTP sequence/timestamp/SSRC clock for a call. Survives FFmpeg
 * restarts: the caller keeps this instance and only replaces the encoder.
 */
export class RtpPacketizer {
    readonly ssrc: number;
    readonly payloadType: number;
    readonly frameSamples: number;
    private sequence: number;
    private timestamp: number;
    private afterSilence = true;

    constructor(opts?: {
        ssrc?: number;
        sequence?: number;
        timestamp?: number;
        payloadType?: number;
        frameSamples?: number;
    }) {
        this.ssrc = opts?.ssrc ?? randomUInt32();
        this.payloadType = opts?.payloadType ?? PCMU_PAYLOAD_TYPE;
        this.frameSamples = opts?.frameSamples ?? PCMU_FRAME_SAMPLES;
        this.sequence = opts?.sequence ?? randomUInt16();
        this.timestamp = opts?.timestamp ?? randomUInt32();
    }

    get sequenceNumber(): number {
        return this.sequence;
    }

    get rtpTimestamp(): number {
        return this.timestamp;
    }

    /**
     * Advances the media clock without sending a packet. Used after a stall
     * so the next packet's timestamp jumps by the skipped duration (RFC 3550)
     * instead of a single frame.
     */
    advanceFrames(frames: number, samplesPerFrame = this.frameSamples): void {
        if (frames <= 0) return;
        this.timestamp = (this.timestamp + Math.trunc(frames) * samplesPerFrame) >>> 0;
    }

    /**
     * Packs one 20 ms frame and advances sequence and timestamp. The marker
     * bit is set on the first non-silence packet after silence (a talkspurt).
     */
    packetize(payload: Uint8Array, opts?: { silence?: boolean }): PackedRtp {
        const silence = opts?.silence === true;
        const marker = this.afterSilence && !silence;
        const header: RtpHeader = {
            version: RTP_VERSION,
            marker,
            payloadType: this.payloadType,
            sequence: this.sequence,
            timestamp: this.timestamp,
            ssrc: this.ssrc,
        };
        const packet = packRtp({
            marker,
            payloadType: this.payloadType,
            sequence: this.sequence,
            timestamp: this.timestamp,
            ssrc: this.ssrc,
            payload,
        });
        this.sequence = (this.sequence + 1) & 0xffff;
        this.timestamp = (this.timestamp + this.frameSamples) >>> 0;
        this.afterSilence = silence;
        return { packet, header };
    }
}

/** 20 ms pacer: one PCMU RTP packet per tick, silence when the queue is empty. */
export interface RtpPacerOptions {
    ptimeMs?: number;
    frameBytes?: number;
    silenceByte?: number;
    now?: () => number;
}

export class PcmuRtpPacer {
    private readonly queue: FramePacer;
    private readonly ptimeMs: number;
    private framesSent = 0;
    private startMs = 0;
    private timer: ReturnType<typeof setInterval> | undefined;
    private running = false;
    packetsSent = 0;
    octetsSent = 0;
    lastRtpTimestamp = 0;

    constructor(
        readonly packetizer: RtpPacketizer,
        private readonly send: (packet: Buffer, header: RtpHeader) => void,
        nowOrOpts: (() => number) | RtpPacerOptions = Date.now,
        opts?: RtpPacerOptions,
    ) {
        const options: RtpPacerOptions =
            typeof nowOrOpts === 'function' ? { ...(opts ?? {}), now: nowOrOpts } : nowOrOpts;
        this.now = options.now ?? Date.now;
        this.ptimeMs = options.ptimeMs ?? PCMU_PTIME_MS;
        const frameBytes = options.frameBytes ?? g711FrameBytes(this.ptimeMs);
        this.queue = new FramePacer(frameBytes, undefined, options.silenceByte ?? PCMU_SILENCE);
    }

    private readonly now: () => number;

    start(): void {
        if (this.running) return;
        this.running = true;
        this.startMs = this.now();
        this.framesSent = 0;
        this.tick();
        this.timer = setInterval(() => this.tick(), this.ptimeMs);
    }

    stop(): void {
        this.running = false;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    /** Enqueue raw µ-law bytes from the encoder. Older audio is dropped past the latency cap. */
    push(audio: Uint8Array): number {
        return this.queue.push(audio);
    }

    /**
     * Send due frames. A manual call while the interval is not running
     * (unit tests) emits exactly one frame.
     */
    tick(): void {
        if (!this.running) {
            this.emitFrame();
            return;
        }
        const now = this.now();
        const skip = framesToSkip(this.startMs, now, this.framesSent, this.ptimeMs);
        if (skip > 0) this.packetizer.advanceFrames(skip);
        this.framesSent += skip;
        let due = framesDue(this.startMs, now, this.framesSent, this.ptimeMs);
        if (due === 0 && this.framesSent === 0) due = 1;
        for (let i = 0; i < due; i++) this.emitFrame();
    }

    private emitFrame(): void {
        const queued = this.queue.queuedBytes;
        const { frame } = this.queue.nextFrame();
        const packed = this.packetizer.packetize(frame, { silence: queued === 0 });
        this.lastRtpTimestamp = packed.header.timestamp;
        this.packetsSent += 1;
        this.octetsSent += frame.length;
        this.framesSent += 1;
        this.send(packed.packet, packed.header);
    }
}

/**
 * Returns a new destination when inbound RTP comes from the allowed host on a
 * safe port that differs from the current one. Otherwise undefined.
 */
export function learnRtpDestination(
    current: RtpEndpoint,
    rinfo: { address: string; port: number },
    allowedHost: string,
): RtpEndpoint | undefined {
    if (!IPV4_LITERAL.test(rinfo.address) || rinfo.address !== allowedHost) return undefined;
    if (!isSafeRtpPort(rinfo.port)) return undefined;
    if (current.host === rinfo.address && current.port === rinfo.port) return undefined;
    return { host: rinfo.address, port: rinfo.port };
}

export function unixMsToNtp(ms: number): { msw: number; lsw: number } {
    const seconds = Math.floor(ms / 1000) + NTP_UNIX_EPOCH_DELTA;
    const frac = Math.round(((ms % 1000) / 1000) * 0x100000000);
    return { msw: seconds >>> 0, lsw: frac >>> 0 === 0x100000000 ? 0xffffffff : frac >>> 0 };
}

export interface RtcpReportBlock {
    ssrc: number;
    fractionLost?: number;
    packetsLost?: number;
    highestSeq: number;
    jitter?: number;
    lastSrNtp?: number;
    delaySinceLastSr?: number;
}

/** RFC 3550 Sender Report (PT=200), optionally with one reception report. */
export function buildRtcpSenderReport(opts: {
    ssrc: number;
    ntpMs: number;
    rtpTimestamp: number;
    packetsSent: number;
    octetsSent: number;
    report?: RtcpReportBlock;
}): Buffer {
    const rc = opts.report ? 1 : 0;
    const words = 7 + rc * 6;
    const buf = Buffer.alloc(words * 4);
    buf[0] = (RTP_VERSION << 6) | rc;
    buf[1] = RTCP_SR;
    buf.writeUInt16BE(words - 1, 2);
    buf.writeUInt32BE(opts.ssrc >>> 0, 4);
    const ntp = unixMsToNtp(opts.ntpMs);
    buf.writeUInt32BE(ntp.msw, 8);
    buf.writeUInt32BE(ntp.lsw, 12);
    buf.writeUInt32BE(opts.rtpTimestamp >>> 0, 16);
    buf.writeUInt32BE(opts.packetsSent >>> 0, 20);
    buf.writeUInt32BE(opts.octetsSent >>> 0, 24);
    if (opts.report) {
        const lost = (opts.report.packetsLost ?? 0) & 0x7fffff;
        buf.writeUInt32BE(opts.report.ssrc >>> 0, 28);
        buf.writeUInt32BE((((opts.report.fractionLost ?? 0) & 0xff) << 24) | lost, 32);
        buf.writeUInt32BE(opts.report.highestSeq >>> 0, 36);
        buf.writeUInt32BE((opts.report.jitter ?? 0) >>> 0, 40);
        buf.writeUInt32BE((opts.report.lastSrNtp ?? 0) >>> 0, 44);
        buf.writeUInt32BE((opts.report.delaySinceLastSr ?? 0) >>> 0, 48);
    }
    return buf;
}

export function parseRtcpType(packet: Uint8Array): number | undefined {
    if (packet.length < 8) return undefined;
    if (packet[0] >> 6 !== RTP_VERSION) return undefined;
    return packet[1];
}

export function closeUdpSocket(socket: Socket): Promise<void> {
    return new Promise((resolve) => {
        socket.once('close', () => resolve());
        socket.close();
    });
}

/** A free UDP port on the given address. */
export function bindUdpPort(address: string, port = 0): Promise<{ port: number; socket: Socket }> {
    return new Promise((resolve, reject) => {
        const socket = createSocket('udp4');
        const onError = (err: Error) => {
            socket.close();
            reject(err);
        };
        socket.once('error', onError);
        const host = address === '0.0.0.0' ? undefined : address;
        socket.bind(port, host, () => {
            socket.off('error', onError);
            resolve({ port: socket.address().port, socket });
        });
    });
}

/** Even RTP port plus the matching RTCP port (rtp+1), as RFC 3550 prefers. */
export async function bindRtpRtcpPair(
    address: string,
    attempts = 40,
): Promise<{ rtp: { port: number; socket: Socket }; rtcp: { port: number; socket: Socket } }> {
    for (let i = 0; i < attempts; i++) {
        const rtp = await bindUdpPort(address);
        if (rtp.port % 2 !== 0 || rtp.port + 1 > 65535) {
            await closeUdpSocket(rtp.socket);
            continue;
        }
        try {
            const rtcp = await bindUdpPort(address, rtp.port + 1);
            return { rtp, rtcp };
        } catch {
            await closeUdpSocket(rtp.socket);
        }
    }
    throw new Error('could not bind an even RTP port with RTCP on port+1');
}
