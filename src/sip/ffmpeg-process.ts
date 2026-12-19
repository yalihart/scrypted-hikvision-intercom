/**
 * Stop FFmpeg children used for SIP talkback and verify they have exited.
 * SIGTERM first, then SIGKILL if the process is still running.
 */

import type { ChildProcess } from 'node:child_process';

const DEFAULT_TERM_MS = 1000;
const DEFAULT_KILL_MS = 500;

export type StopChildResult = 'already' | 'exited' | 'killed' | 'alive';

/** True when the child has not reported an exit code or signal. */
export function processIsRunning(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
    return child.exitCode === null && child.signalCode === null;
}

/** True if `kill(pid, 0)` succeeds (the process exists and is signalable). */
export function pidIsAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** Send a signal to a pid. Returns false if the process is already gone. */
export function signalPid(pid: number, signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, signal);
        return true;
    } catch {
        return false;
    }
}

export function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (!processIsRunning(child)) return Promise.resolve(true);
    // Test doubles may only implement kill/exitCode. Don't wait on a missing 'exit' API.
    if (typeof child.once !== 'function') return Promise.resolve(false);
    return new Promise((resolve) => {
        const onExit = () => {
            clearTimeout(timer);
            resolve(true);
        };
        const timer = setTimeout(() => {
            if (typeof child.off === 'function') child.off('exit', onExit);
            resolve(!processIsRunning(child));
        }, timeoutMs);
        timer.unref();
        child.once('exit', onExit);
    });
}

/**
 * SIGTERM, wait, then SIGKILL, and report whether the process is actually
 * dead. Callers must not drop the child from their list while the result is
 * `alive`.
 */
export async function stopFfmpegChild(
    child: ChildProcess,
    opts?: { termMs?: number; killMs?: number },
): Promise<StopChildResult> {
    if (!processIsRunning(child)) return 'already';
    try {
        child.kill('SIGTERM');
    } catch {
        // already exiting
    }
    if (await waitForExit(child, opts?.termMs ?? DEFAULT_TERM_MS)) return 'exited';
    try {
        child.kill('SIGKILL');
    } catch {
        // already exiting
    }
    if (await waitForExit(child, opts?.killMs ?? DEFAULT_KILL_MS)) return 'killed';
    return 'alive';
}

export async function stopFfmpegChildren(
    children: ChildProcess[],
    opts?: { termMs?: number; killMs?: number },
): Promise<{ stopped: number; alive: ChildProcess[] }> {
    const results = await Promise.all(children.map((child) => stopFfmpegChild(child, opts)));
    const alive: ChildProcess[] = [];
    let stopped = 0;
    for (let i = 0; i < children.length; i++) {
        if (results[i] === 'alive') alive.push(children[i]!);
        else stopped += 1;
    }
    return { stopped, alive };
}

/**
 * Last-resort kill of leftover talkback pids after the ChildProcess handle
 * was lost. SIGTERM, then SIGKILL if the pid is still alive.
 */
export function reapPids(pids: Array<number | undefined>): number {
    let killed = 0;
    for (const pid of pids) {
        if (pid === undefined || !pidIsAlive(pid)) continue;
        signalPid(pid, 'SIGTERM');
        if (pidIsAlive(pid)) signalPid(pid, 'SIGKILL');
        if (!pidIsAlive(pid)) killed += 1;
    }
    return killed;
}
