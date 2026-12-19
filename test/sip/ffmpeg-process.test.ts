import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { pidIsAlive, processIsRunning, reapPids, stopFfmpegChild } from '../../src/sip/ffmpeg-process';

function longLived(): ReturnType<typeof spawn> {
    return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
}

function stubbornMock(): ChildProcess {
    const child = new EventEmitter() as ChildProcess;
    const signals: NodeJS.Signals[] = [];
    Object.assign(child, {
        exitCode: null,
        signalCode: null,
        pid: 999001,
        kill(signal?: NodeJS.Signals) {
            const sig = signal ?? 'SIGTERM';
            signals.push(sig);
            if (sig === 'SIGKILL') {
                (child as ChildProcess & { exitCode: number | null }).exitCode = null;
                (child as ChildProcess & { signalCode: NodeJS.Signals | null }).signalCode = 'SIGKILL';
                queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
            }
            return true;
        },
        signals,
    });
    return child;
}

test('stopFfmpegChild SIGTERMs a process and verifies it has exited', async () => {
    const child = longLived();
    assert.ok(child.pid);
    assert.equal(processIsRunning(child), true);
    const result = await stopFfmpegChild(child, { termMs: 1000, killMs: 500 });
    assert.equal(result, 'exited');
    assert.equal(processIsRunning(child), false);
    assert.equal(pidIsAlive(child.pid!), false);
});

test('stopFfmpegChild SIGKILLs a process that ignores SIGTERM', async () => {
    const child = stubbornMock();
    const result = await stopFfmpegChild(child, { termMs: 30, killMs: 200 });
    assert.equal(result, 'killed');
    assert.equal(processIsRunning(child), false);
    const signals = (child as ChildProcess & { signals: NodeJS.Signals[] }).signals;
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});

test('stopFfmpegChild reports already when the process has exited', async () => {
    const child = longLived();
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    assert.equal(await stopFfmpegChild(child), 'already');
});

test('reapPids SIGKILLs leftover pids and they exit', async () => {
    const child = longLived();
    const pid = child.pid!;
    assert.equal(pidIsAlive(pid), true);
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    reapPids([pid, 0, undefined]);
    await exited;
    assert.equal(pidIsAlive(pid), false);
});
