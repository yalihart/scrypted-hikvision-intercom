import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ok } from '../src/sdk/errors';
import { WorkerSdkHost, type WorkerLike } from '../src/sdk/host';
import type { HostMessage, WorkerMessage } from '../src/sdk/protocol';
import { recordingConsole } from './helpers/fakes';

/** A worker that answers like host-worker.ts, scripted per test. */
class FakeWorker extends EventEmitter implements WorkerLike {
    readonly received: HostMessage[] = [];
    terminated = false;
    constructor(private readonly respond: (message: HostMessage, worker: FakeWorker) => void) {
        super();
        setImmediate(() => this.send({ kind: 'ready', result: ok({ version: '6.1.8.101' }) }));
    }
    postMessage(message: HostMessage): void {
        this.received.push(message);
        this.respond(message, this);
    }
    send(message: WorkerMessage): void {
        this.emit('message', message);
    }
    async terminate(): Promise<number> {
        this.terminated = true;
        return 0;
    }
}

function makeHost(
    respond: (message: HostMessage, worker: FakeWorker) => void,
    callTimeoutMs = 200,
    onFatal?: (reason: string) => void,
    fatalShutdownMs = 100,
) {
    const workers: FakeWorker[] = [];
    const console = recordingConsole();
    const host = new WorkerSdkHost(
        { sdkDir: '/sdk', koffiPath: '/koffi' },
        {
            createWorker: () => {
                const worker = new FakeWorker(respond);
                workers.push(worker);
                return worker;
            },
            callTimeoutMs,
            readyTimeoutMs: 500,
            restartBackoffMs: 0,
            fatalShutdownMs,
            onFatal,
            console,
        },
    );
    return { host, workers, console };
}

const echo = (message: HostMessage, worker: FakeWorker) => {
    if (message.kind === 'shutdown') setImmediate(() => worker.emit('exit', 0));
    if (message.kind === 'call') setImmediate(() => worker.send({ kind: 'result', id: message.id, result: ok(42) }));
};

test('calls go to the worker and resolve with its result', async () => {
    const { host, workers } = makeHost(echo);
    assert.deepEqual(await host.armAlarms(0), ok(42));
    assert.equal(workers.length, 1);
    const call = workers[0].received.find((m) => m.kind === 'call');
    assert.equal(call?.kind === 'call' && call.op, 'armAlarms');
    await host.close();
});

test('alarms from the worker reach listeners', async () => {
    const { host, workers } = makeHost(echo);
    await host.version();
    const seen: number[] = [];
    host.onAlarm((alarm) => seen.push(alarm.command));
    workers[0].send({ kind: 'alarm', userId: 0, command: 0x1133, bytes: new Uint8Array(4) });
    assert.deepEqual(seen, [0x1133]);
    await host.close();
});

test('S4: a call that never returns stops the SDK, tries a clean shutdown, and asks for a plugin restart', async () => {
    let first = true;
    const fatal: string[] = [];
    const { host, workers, console } = makeHost(
        (message, worker) => {
            if (message.kind === 'call' && first) {
                first = false;
                return; // hang inside the SDK
            }
            echo(message, worker);
        },
        50,
        (reason) => fatal.push(reason),
    );
    const resets: string[] = [];
    host.onReset((reason) => resets.push(reason));
    const hung = await host.login({ address: 'h', port: 8000, username: 'u', password: 'p' });
    assert.equal(hung.ok, false);
    assert.match(hung.ok ? '' : (hung.error.detail ?? ''), /no answer from the SDK within 50 ms/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(workers[0].received.at(-1)?.kind, 'shutdown', 'best-effort Logout/Cleanup was requested');
    assert.equal(workers[0].terminated, true);
    assert.equal(resets.length, 1);
    assert.equal(fatal.length, 1);
    assert.match(fatal[0], /login did not return within 50 ms/);
    assert.ok(console.lines.some((line) => line.startsWith('error HCNetSDK FAILURE')));
    // No in-process re-initialisation: later calls fail and no second worker starts.
    const after = await host.armAlarms(0);
    assert.equal(after.ok, false);
    assert.match(after.ok ? '' : (after.error.detail ?? ''), /waiting for the plugin restart/);
    assert.equal(workers.length, 1);
});

test('S4: the shutdown attempt is bounded by a short deadline when the worker stays stuck', async () => {
    const fatal: string[] = [];
    const { host, workers } = makeHost(
        () => {},
        30,
        (reason) => fatal.push(reason),
        40,
    ); // never answers anything
    const started = Date.now();
    await host.version().catch(() => undefined);
    const hung = await host.armAlarms(0);
    assert.equal(hung.ok, false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(fatal.length, 1);
    assert.equal(workers[0].terminated, true);
    assert.ok(Date.now() - started < 1000);
});

test('S4: a worker that exits during a call is fatal too', async () => {
    const fatal: string[] = [];
    const { host, workers } = makeHost(
        (message, worker) => {
            if (message.kind === 'call') setImmediate(() => worker.emit('exit', 1));
            else echo(message, worker);
        },
        200,
        (reason) => fatal.push(reason),
    );
    const failed = await host.armAlarms(0);
    assert.equal(failed.ok, false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(fatal, ['SDK worker exited with code 1']);
    assert.equal((await host.armAlarms(0)).ok, false);
    assert.equal(workers.length, 1);
});

test('close asks the worker to shut down cleanly before terminating it', async () => {
    const { host, workers } = makeHost((message, worker) => {
        if (message.kind === 'shutdown') setImmediate(() => worker.emit('exit', 0));
        else echo(message, worker);
    });
    await host.version();
    await host.close();
    assert.equal(workers[0].received.at(-1)?.kind, 'shutdown');
    assert.equal(workers[0].terminated, true);
    const after = await host.version();
    assert.equal(after.ok, false);
});
