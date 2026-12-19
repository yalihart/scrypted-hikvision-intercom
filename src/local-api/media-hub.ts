/**
 * Shared RTSP -> local RTP fan-out hub for LAN WebRTC sessions.
 *
 * Maintains at most one upstream ffmpeg pull per stream ("sub" or "main") and
 * fans out raw H.264 video + PCMU audio RTP packets to every WebRTC viewer with
 * zero video transcoding (-c copy). Prefers Scrypted's prebuffer rebroadcast
 * URL when available so the doorbell does not see an extra RTSP pull, falling
 * back to a single shared direct RTSP pull.
 *
 * Starts on the first subscriber and stops cleanly after the last leaves.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createSocket, type Socket } from 'node:dgram';
import { apiError } from './errors';
import type { WebRtcVideoStream } from './types';

export interface MediaHubSubscriber {
    onVideoRtp(packet: Buffer): void;
    onAudioRtp(packet: Buffer): void;
    onSourceClosed?(reason: string): void;
}

export interface MediaHubSubscription {
    unsubscribe(): void;
}

export interface MediaHub {
    subscribe(stream: WebRtcVideoStream, subscriber: MediaHubSubscriber): Promise<MediaHubSubscription>;
    stopAll(): Promise<void>;
}

export interface RtspMediaHubLogger {
    info(message: string): void;
    warn(message: string): void;
}

export interface RtspMediaHubOptions {
    resolveUrl(stream: WebRtcVideoStream): Promise<{ url: string; source: 'rebroadcast' | 'rtsp' } | undefined>;
    ffmpegPath(): Promise<string>;
    logger: RtspMediaHubLogger;
    spawnFn?: typeof spawn;
    /** Brief startup window to catch immediate ffmpeg/RTSP failures. Default 150 ms. */
    startupCheckMs?: number;
}

/** Builds zero-transcode ffmpeg args that copy H.264 video and PCMU audio to local RTP ports. */
export function buildHubFfmpegArgs(url: string, videoPort: number, audioPort: number): string[] {
    return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-rtsp_transport',
        'tcp',
        '-fflags',
        '+nobuffer+genpts',
        '-flags',
        'low_delay',
        '-i',
        url,
        '-map',
        '0:v:0',
        '-c:v',
        'copy',
        '-an',
        '-f',
        'rtp',
        '-payload_type',
        '96',
        `rtp://127.0.0.1:${videoPort}?pkt_size=1200`,
        '-map',
        '0:a:0?',
        '-c:a',
        'copy',
        '-vn',
        '-f',
        'rtp',
        '-payload_type',
        '0',
        `rtp://127.0.0.1:${audioPort}`,
    ];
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

function closeSocket(socket: Socket | undefined): Promise<void> {
    if (!socket) return Promise.resolve();
    return new Promise((resolve) => {
        try {
            socket.close(() => resolve());
        } catch {
            resolve();
        }
    });
}

interface RunningPull {
    stream: WebRtcVideoStream;
    source: 'rebroadcast' | 'rtsp';
    subscribers: Set<MediaHubSubscriber>;
    videoSocket: Socket;
    audioSocket: Socket;
    child: ChildProcess;
    stopped: boolean;
}

export class RtspMediaHub implements MediaHub {
    private readonly pulls = new Map<WebRtcVideoStream, RunningPull>();
    private readonly starting = new Map<WebRtcVideoStream, Promise<RunningPull>>();

    constructor(private readonly options: RtspMediaHubOptions) {}

    activeSubscriberCount(stream?: WebRtcVideoStream): number {
        if (stream) return this.pulls.get(stream)?.subscribers.size ?? 0;
        let total = 0;
        for (const pull of this.pulls.values()) total += pull.subscribers.size;
        return total;
    }

    async subscribe(stream: WebRtcVideoStream, subscriber: MediaHubSubscriber): Promise<MediaHubSubscription> {
        let pull = this.pulls.get(stream);
        if (!pull) {
            let pending = this.starting.get(stream);
            if (!pending) {
                pending = this.startPull(stream);
                this.starting.set(stream, pending);
            }
            try {
                pull = await pending;
            } finally {
                if (this.starting.get(stream) === pending) this.starting.delete(stream);
            }
        }
        pull.subscribers.add(subscriber);
        let removed = false;
        return {
            unsubscribe: () => {
                if (removed) return;
                removed = true;
                pull.subscribers.delete(subscriber);
                if (pull.subscribers.size === 0 && this.pulls.get(stream) === pull) {
                    void this.stopPull(pull, 'last subscriber left');
                }
            },
        };
    }

    async stopAll(): Promise<void> {
        const active = [...this.pulls.values()];
        this.pulls.clear();
        await Promise.all(active.map((pull) => this.stopPull(pull, 'hub stopped')));
    }

    private async startPull(stream: WebRtcVideoStream): Promise<RunningPull> {
        const resolved = await this.options.resolveUrl(stream);
        if (!resolved?.url) {
            throw apiError(503, 'media_unavailable', `Video stream "${stream}" is not configured or unavailable`);
        }
        const ffmpegPath = await this.options.ffmpegPath();
        const [videoBind, audioBind] = await Promise.all([bindLoopbackUdp(), bindLoopbackUdp()]);
        const args = buildHubFfmpegArgs(resolved.url, videoBind.port, audioBind.port);

        let child: ChildProcess;
        try {
            child = (this.options.spawnFn ?? spawn)(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (e) {
            await Promise.all([closeSocket(videoBind.socket), closeSocket(audioBind.socket)]);
            throw apiError(503, 'media_unavailable', `Failed to start media relay: ${String(e)}`);
        }

        const pull: RunningPull = {
            stream,
            source: resolved.source,
            subscribers: new Set(),
            videoSocket: videoBind.socket,
            audioSocket: audioBind.socket,
            child,
            stopped: false,
        };

        videoBind.socket.on('message', (msg) => {
            if (pull.stopped) return;
            for (const sub of pull.subscribers) {
                try {
                    sub.onVideoRtp(msg);
                } catch {
                    // subscriber error must not break fan-out
                }
            }
        });
        audioBind.socket.on('message', (msg) => {
            if (pull.stopped) return;
            for (const sub of pull.subscribers) {
                try {
                    sub.onAudioRtp(msg);
                } catch {
                    // subscriber error must not break fan-out
                }
            }
        });

        let earlyExit: string | undefined;
        let lastStderr = '';
        child.stderr?.on('data', (chunk: Buffer) => {
            const line = chunk.toString('utf8').trim();
            if (line) lastStderr = line.slice(0, 200);
        });
        child.on('error', (err) => {
            earlyExit = err.message;
            if (!pull.stopped) {
                this.options.logger.warn(`WebRTC media hub (${stream}) ffmpeg error: ${err.message}`);
                void this.stopPull(pull, err.message);
            }
        });
        child.on('exit', (code, signal) => {
            const reason = `ffmpeg exited (code ${code}, signal ${signal})${lastStderr ? `: ${lastStderr}` : ''}`;
            earlyExit = reason;
            if (!pull.stopped) {
                this.options.logger.warn(`WebRTC media hub (${stream}) stopped unexpectedly: ${reason}`);
                void this.stopPull(pull, reason);
            }
        });

        const checkMs = this.options.startupCheckMs ?? 150;
        if (checkMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, checkMs));
        }
        if (earlyExit || pull.stopped) {
            await this.stopPull(pull, earlyExit ?? 'startup failed');
            throw apiError(503, 'media_unavailable', `Video stream "${stream}" could not be opened`);
        }

        this.pulls.set(stream, pull);
        this.options.logger.info(`WebRTC media hub started (${stream}, source=${resolved.source})`);
        return pull;
    }

    private async stopPull(pull: RunningPull, reason: string): Promise<void> {
        if (pull.stopped) return;
        pull.stopped = true;
        if (this.pulls.get(pull.stream) === pull) {
            this.pulls.delete(pull.stream);
        }
        const subs = [...pull.subscribers];
        pull.subscribers.clear();
        try {
            pull.child.kill('SIGKILL');
        } catch {
            // already gone
        }
        await Promise.all([closeSocket(pull.videoSocket), closeSocket(pull.audioSocket)]);
        for (const sub of subs) {
            try {
                sub.onSourceClosed?.(reason);
            } catch {
                // ignore
            }
        }
        this.options.logger.info(`WebRTC media hub stopped (${pull.stream}: ${reason})`);
    }
}
