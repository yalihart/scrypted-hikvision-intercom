import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { pidIsAlive } from '../../src/sip/ffmpeg-process';
import { startIdleFfmpegWatchdog } from '../../src/sip/idle-watchdog';

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function longLived(): ReturnType<typeof spawn> {
    return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
}

test('idle watchdog kills leftover talkback pids after the grace period', async () => {
    const child = longLived();
    const pid = child.pid!;
    const warnings: string[] = [];
    const watch = startIdleFfmpegWatchdog({
        isIdle: () => true,
        pids: () => [pid],
        intervalMs: 40,
        graceMs: 50,
        logger: { warn: (m) => warnings.push(m) },
    });
    try {
        const exited = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('watchdog did not reap pid ' + pid)), 2000);
            child.once('exit', () => {
                clearTimeout(timer);
                resolve();
            });
        });
        await exited;
        assert.equal(pidIsAlive(pid), false);
        assert.ok(warnings.some((m) => m.includes(String(pid))));
    } finally {
        watch.stop();
        if (pidIsAlive(pid)) child.kill('SIGKILL');
    }
});

test('idle watchdog does not kill pids while a call is active', async () => {
    const child = longLived();
    const pid = child.pid!;
    const watch = startIdleFfmpegWatchdog({
        isIdle: () => false,
        pids: () => [pid],
        intervalMs: 40,
        graceMs: 30,
    });
    try {
        await wait(200);
        assert.equal(pidIsAlive(pid), true);
    } finally {
        watch.stop();
        child.kill('SIGKILL');
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
});
