import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FATAL_TIMES_KEY, RestartGuard } from '../src/restart-guard';

function memoryStorage() {
    const map = new Map<string, string>();
    return {
        map,
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => void map.set(key, value),
        removeItem: (key: string) => void map.delete(key),
    };
}

const MIN = 60_000;

test('R2: the first two fatals restart; the third within 10 minutes stops restarts and shows a status', () => {
    const storage = memoryStorage();
    let now = 0;
    // A new guard per "process", as after each restart; the times survive in storage.
    assert.deepEqual(new RestartGuard(storage, () => now).recordFatal(), { restart: true, count: 1 });
    now += 3 * MIN;
    assert.deepEqual(new RestartGuard(storage, () => now).recordFatal(), { restart: true, count: 2 });
    now += 3 * MIN;
    const guard = new RestartGuard(storage, () => now);
    assert.deepEqual(guard.recordFatal(), { restart: false, count: 3 });
    assert.equal(guard.suspended, true);
    assert.match(guard.status()!, /^STOPPED: HCNetSDK failed 3 times within 10 minutes/);
    // Further fatals in the same process never restart.
    now += 30 * MIN;
    assert.equal(guard.recordFatal().restart, false);
});

test('R2: fatals spread over more than 10 minutes keep restarting', () => {
    const storage = memoryStorage();
    let now = 0;
    for (let i = 0; i < 6; i++) {
        assert.equal(new RestartGuard(storage, () => now).recordFatal().restart, true, `fatal ${i + 1}`);
        now += 6 * MIN;
    }
    assert.ok(JSON.parse(storage.map.get(FATAL_TIMES_KEY)!).length <= 2);
});

test('R2: suspension survives until a manual reset or a user reload', () => {
    const storage = memoryStorage();
    let now = 0;
    for (let i = 0; i < 3; i++) new RestartGuard(storage, () => now++).recordFatal();
    assert.equal(new RestartGuard(storage).suspended, true);

    // The resume button.
    const guard = new RestartGuard(storage, () => now);
    guard.reset();
    assert.equal(guard.suspended, false);
    assert.equal(guard.status(), undefined);
    assert.equal(guard.recordFatal().count, 1, 'the history is cleared');

    // A plugin load while suspended can only be the user's (or the server's) reload.
    for (let i = 0; i < 2; i++) new RestartGuard(storage, () => now++).recordFatal();
    const reloaded = new RestartGuard(storage, () => now);
    assert.equal(reloaded.suspended, true);
    assert.equal(reloaded.onPluginLoad(), true);
    assert.equal(reloaded.suspended, false);
    // A load after our own (not suspended) restart keeps the count.
    reloaded.recordFatal();
    assert.equal(new RestartGuard(storage, () => now).onPluginLoad(), false);
    assert.equal(JSON.parse(storage.map.get(FATAL_TIMES_KEY)!).length, 1);
});

test('R2: corrupt stored times are ignored', () => {
    const storage = memoryStorage();
    storage.setItem(FATAL_TIMES_KEY, 'not json');
    assert.deepEqual(new RestartGuard(storage, () => 0).recordFatal(), { restart: true, count: 1 });
});
