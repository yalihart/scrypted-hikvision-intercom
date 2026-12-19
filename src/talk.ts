/**
 * Two-way talk over the SDK.
 *
 * Audio path: Scrypted intercom media → ffmpeg (8 kHz mono G.711) → TalkSession →
 * SDK worker queue → FramePacer → NET_DVR_VoiceComSendData every 20 ms.
 * The doorbell's own audio keeps coming over RTSP, so the voice session is opened
 * with a NULL data callback (proven on the KV9503 in the Phase 2 spike).
 *
 * The pacing clock runs in the SDK worker, not here, so a busy Scrypted main thread
 * cannot make the doorbell's speaker stutter.
 */

import { spawn } from 'node:child_process';
import { AudioEncoding, ULAW_SILENCE, VOICE_FRAME_BYTES, VOICE_FRAME_MS } from './sdk/constants';
import { describeError, type Result } from './sdk/errors';
import type { VoiceStats } from './sdk/protocol';

/** At most this much audio waits in the queue; older audio is dropped to keep latency low. */
export const MAX_QUEUED_MS = 400;
/** Never send more than this many frames in one clock tick, even after a long stall. */
export const MAX_CATCH_UP_FRAMES = 5;
/**
 * If the worker was blocked (a synchronous SDK call) for longer than this many frames,
 * the missed time is skipped rather than sent late as a burst.
 */
export const MAX_STALL_FRAMES = 10;

/** One frame ready to send. */
export interface PacedFrame {
    frame: Buffer;
    /** True when the frame is (partly) silence padding because no audio was queued. */
    padded: boolean;
}

/**
 * Cuts a byte stream into fixed-size voice frames.
 * Pure data structure: the caller decides when a frame is due (see framesDue).
 */
export class FramePacer {
    private queue = Buffer.alloc(0);
    private readonly maxQueuedBytes: number;

    constructor(
        private readonly frameBytes = VOICE_FRAME_BYTES,
        maxQueuedMs = MAX_QUEUED_MS,
        private readonly silenceByte = ULAW_SILENCE,
    ) {
        this.maxQueuedBytes = Math.round((frameBytes * maxQueuedMs) / VOICE_FRAME_MS);
    }

    /** Bytes waiting to be sent. */
    get queuedBytes(): number {
        return this.queue.length;
    }

    /** Appends audio; returns how many of the oldest bytes were dropped to respect the latency cap. */
    push(audio: Uint8Array): number {
        this.queue = Buffer.concat([this.queue, audio]);
        const excess = this.queue.length - this.maxQueuedBytes;
        if (excess <= 0) return 0;
        this.queue = this.queue.subarray(excess);
        return excess;
    }

    /** Takes one frame, padding with silence when not enough audio is queued. */
    nextFrame(): PacedFrame {
        const frame = Buffer.alloc(this.frameBytes, this.silenceByte);
        const take = Math.min(this.frameBytes, this.queue.length);
        this.queue.copy(frame, 0, 0, take);
        this.queue = this.queue.subarray(take);
        return { frame, padded: take < this.frameBytes };
    }
}

/**
 * How many frames should be sent now so that, on average, one frame leaves every
 * frameMs since startMs. Capped so a stalled thread does not burst audio.
 */
export function framesDue(startMs: number, nowMs: number, framesSent: number, frameMs = VOICE_FRAME_MS): number {
    const expected = Math.floor((nowMs - startMs) / frameMs);
    return Math.max(0, Math.min(MAX_CATCH_UP_FRAMES, expected - framesSent));
}

/**
 * Frames to write off after a stall: when the clock is more than MAX_STALL_FRAMES behind
 * (for example because a synchronous SDK call blocked the worker), all but one missed
 * frame are skipped so talk resumes in real time instead of bursting stale audio.
 */
export function framesToSkip(startMs: number, nowMs: number, framesDone: number, frameMs = VOICE_FRAME_MS): number {
    const behind = Math.floor((nowMs - startMs) / frameMs) - framesDone;
    return behind > MAX_STALL_FRAMES ? behind - 1 : 0;
}

/** The ffmpeg codec that matches the doorbell's talk encoding. */
export type TalkCodec = 'pcm_mulaw' | 'pcm_alaw';

/** Maps NET_DVR_COMPRESSION_AUDIO.byAudioEncType to an ffmpeg codec, or undefined if unsupported. */
export function codecForEncoding(encoding: number): TalkCodec | undefined {
    if (encoding === AudioEncoding.G711Ulaw) return 'pcm_mulaw';
    if (encoding === AudioEncoding.G711Alaw) return 'pcm_alaw';
    return undefined;
}

/** A running audio producer (normally ffmpeg or a WebRTC uplink push source). */
export interface AudioSource {
    onData(listener: (chunk: Buffer) => void): void;
    onEnd(listener: (reason: string) => void): void;
    stop(): void;
}

/** An in-process AudioSource driven by pushed G.711 chunks (e.g. from WebRTC). */
export interface PushAudioSource extends AudioSource {
    push(chunk: Uint8Array): void;
    end(reason?: string): void;
}

export function createPushAudioSource(): PushAudioSource {
    const dataListeners = new Set<(chunk: Buffer) => void>();
    const endListeners = new Set<(reason: string) => void>();
    let stopped = false;
    return {
        onData: (listener) => {
            dataListeners.add(listener);
        },
        onEnd: (listener) => {
            endListeners.add(listener);
        },
        push: (chunk) => {
            if (stopped || chunk.length === 0) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            for (const listener of dataListeners) listener(buf);
        },
        end: (reason = 'stream ended') => {
            if (stopped) return;
            stopped = true;
            for (const listener of endListeners) listener(reason);
        },
        stop: () => {
            stopped = true;
            dataListeners.clear();
            endListeners.clear();
        },
    };
}

/** Starts an audio producer for the given codec. */
export type AudioSourceFactory = (codec: TalkCodec) => Promise<AudioSource>;

/** The SDK voice calls for one logged-in device. */
export interface VoiceChannel {
    getEncoding(): Promise<Result<number>>;
    start(): Promise<Result<number>>;
    queue(voiceHandle: number, audio: Uint8Array): void;
    stop(voiceHandle: number): Promise<Result<VoiceStats>>;
}

type TalkConsole = Pick<Console, 'info' | 'warn' | 'error'>;

/**
 * One device's talk state. start() and stop() are queued, so overlapping calls
 * from HomeKit (which often sends stop and start back to back) run in order.
 */
export class TalkSession {
    private voiceHandle: number | undefined;
    private source: AudioSource | undefined;
    private chain: Promise<void> = Promise.resolve();

    constructor(
        private readonly voice: VoiceChannel,
        private readonly console: TalkConsole,
    ) {}

    /** True while a voice session is open. */
    get active(): boolean {
        return this.voiceHandle !== undefined;
    }

    /** Opens the voice session and starts streaming audio from the factory. Restarts if already active. */
    start(createSource: AudioSourceFactory): Promise<void> {
        return this.enqueue(async () => {
            await this.stopNow('restart');
            const codec = await this.pickCodec();
            const opened = await this.voice.start();
            if (!opened.ok) throw new Error(describeError(opened.error));
            const handle = opened.value;
            this.voiceHandle = handle;
            try {
                const source = await createSource(codec);
                this.source = source;
                source.onData((chunk) => {
                    if (this.voiceHandle === handle) this.voice.queue(handle, chunk);
                });
                source.onEnd((reason) => {
                    if (this.source === source) void this.stop(`audio source ended: ${reason}`);
                });
                this.console.info(`Talk started (${codec}, voice handle ${handle})`);
            } catch (e) {
                await this.stopNow('audio source failed to start');
                throw e;
            }
        });
    }

    /** Stops streaming and closes the voice session. Safe to call when not active. */
    stop(reason = 'stop requested'): Promise<void> {
        return this.enqueue(() => this.stopNow(reason));
    }

    private enqueue(operation: () => Promise<void>): Promise<void> {
        const run = this.chain.then(operation);
        // Keep the chain alive after a failure so later calls still run.
        this.chain = run.catch(() => undefined);
        return run;
    }

    private async pickCodec(): Promise<TalkCodec> {
        const encoding = await this.voice.getEncoding();
        if (!encoding.ok) {
            this.console.warn(`${describeError(encoding.error)}; assuming G.711 mu-law`);
            return 'pcm_mulaw';
        }
        const codec = codecForEncoding(encoding.value);
        if (!codec) {
            this.console.warn(`Doorbell talk encoding ${encoding.value} is not G.711; trying mu-law`);
            return 'pcm_mulaw';
        }
        return codec;
    }

    private async stopNow(reason: string): Promise<void> {
        const source = this.source;
        const handle = this.voiceHandle;
        this.source = undefined;
        this.voiceHandle = undefined;
        source?.stop();
        if (handle === undefined) return;
        const stopped = await this.voice.stop(handle);
        if (stopped.ok) {
            const s = stopped.value;
            this.console.info(
                `Talk stopped (${reason}): ${s.framesSent} frames sent, ${s.framesFailed} failed, ${s.silenceFrames} silence`,
            );
        } else {
            this.console.warn(`Talk stop (${reason}): ${describeError(stopped.error)}`);
        }
    }
}

/** Builds the ffmpeg arguments that turn any Scrypted audio input into raw 8 kHz mono G.711. */
export function ffmpegTalkArguments(inputArguments: string[], codec: TalkCodec): string[] {
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        ...inputArguments,
        '-vn',
        '-sn',
        '-dn',
        '-acodec',
        codec,
        '-ar',
        '8000',
        '-ac',
        '1',
        '-f',
        codec === 'pcm_mulaw' ? 'mulaw' : 'alaw',
        'pipe:1',
    ];
}

/** Starts ffmpeg as an AudioSource. The arguments are not logged because inputs can carry URLs with tokens. */
export function spawnFfmpegAudio(ffmpegPath: string, args: string[], console: TalkConsole): AudioSource {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stopped = false;
    child.stderr.on('data', (data: Buffer) => console.warn(`talk ffmpeg: ${data.toString().trim()}`));
    return {
        onData: (listener) => child.stdout.on('data', listener),
        onEnd: (listener) => {
            child.on('exit', (code, signal) => {
                if (!stopped) listener(`ffmpeg exited (code ${code}, signal ${signal})`);
            });
            child.on('error', (error) => listener(`ffmpeg failed: ${error.message}`));
        },
        stop: () => {
            stopped = true;
            child.kill('SIGKILL');
        },
    };
}
