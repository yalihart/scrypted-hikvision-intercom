/**
 * When the SIP call is idle, kill any leftover talkback FFmpeg processes.
 * This is a safety net for a missed BYE/CANCEL/hang-up cleanup.
 */

import { pidIsAlive, reapPids } from './ffmpeg-process';

export interface IdleFfmpegWatchdogHooks {
    isIdle(): boolean;
    pids(): Array<number | undefined>;
    intervalMs?: number;
    graceMs?: number;
    logger?: { warn(message: string): void };
}

export interface IdleFfmpegWatchdog {
    stop(): void;
}

/**
 * Polls while started. After the call has been idle for `graceMs`, any
 * still-live pids from `pids()` are SIGTERM'd and then SIGKILL'd.
 */
export function startIdleFfmpegWatchdog(hooks: IdleFfmpegWatchdogHooks): IdleFfmpegWatchdog {
    const intervalMs = hooks.intervalMs ?? 1000;
    const graceMs = hooks.graceMs ?? 1000;
    let idleSince: number | undefined;
    const timer = setInterval(() => {
        if (!hooks.isIdle()) {
            idleSince = undefined;
            return;
        }
        idleSince ??= Date.now();
        if (Date.now() - idleSince < graceMs) return;
        const live = [...new Set(hooks.pids().filter((pid): pid is number => pidIsAlive(pid ?? 0)))];
        if (live.length === 0) return;
        hooks.logger?.warn(
            `Idle call watchdog: killing leftover talkback ffmpeg pid${live.length === 1 ? '' : 's'} ${live.join(', ')}`,
        );
        reapPids(live);
    }, intervalMs);
    timer.unref();
    return {
        stop() {
            clearInterval(timer);
        },
    };
}
