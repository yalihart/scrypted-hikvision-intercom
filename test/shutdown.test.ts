import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SIGTERM_SHUTDOWN_MS, shutdownPlugin } from '../src/shutdown';

test('N2: shutdown releases every doorbell before closing the SDK host', async () => {
    const order: string[] = [];
    const doorbell = (name: string) => ({
        release: async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            order.push(`release ${name}`);
        },
    });
    const warnings: string[] = [];
    await shutdownPlugin(
        [doorbell('a'), doorbell('b')],
        { close: async () => void order.push('host.close') },
        {
            warn: (line: string) => warnings.push(line),
        },
    );
    assert.deepEqual(order, ['release a', 'release b', 'host.close']);
    assert.deepEqual(warnings, []);
});

test('N2: a failing release still closes the host, and a stuck one cannot block past the deadline', async () => {
    const order: string[] = [];
    const warnings: string[] = [];
    await shutdownPlugin(
        [{ release: () => Promise.reject(new Error('boom')) }],
        { close: async () => void order.push('host.close') },
        { warn: (line: string) => warnings.push(line) },
    );
    assert.deepEqual(order, ['host.close']);
    assert.match(warnings[0], /boom/);

    const started = Date.now();
    await shutdownPlugin([{ release: () => new Promise(() => {}) }], undefined, { warn: (l) => warnings.push(l) }, 30);
    assert.ok(Date.now() - started < 500);
    assert.match(warnings.at(-1)!, /did not finish within 30 ms/);
});

test('SIGTERM: shutdown with the SIGTERM deadline returns in about 800 ms, before Scrypted SIGKILLs at ~1 s', async () => {
    assert.equal(SIGTERM_SHUTDOWN_MS, 800);
    const warnings: string[] = [];
    const started = performance.now();
    await shutdownPlugin(
        [{ release: () => new Promise(() => {}) }], // a doorbell stuck in the SDK
        { close: () => new Promise(() => {}) },
        { warn: (line) => warnings.push(line) },
        SIGTERM_SHUTDOWN_MS,
    );
    const took = performance.now() - started;
    assert.ok(took >= 790 && took < 950, `took ${took.toFixed(0)} ms`);
    assert.match(warnings.at(-1)!, /within 800 ms/);
});
