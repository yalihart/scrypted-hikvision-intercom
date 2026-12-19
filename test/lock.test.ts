import { consoleLines, storageFor } from './helpers/scrypted';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LockState } from '@scrypted/sdk';
import { AUTO_RELOCK_SETTING_KEY } from '../src/auto-relock';
import { HikvisionSdkLock, RELAY_OPEN_SETTING_KEY } from '../src/lock';

function makeLock(nativeId: string, stored?: string) {
    if (stored !== undefined) storageFor(nativeId).setItem(AUTO_RELOCK_SETTING_KEY, stored);
    const commands: string[] = [];
    const lock = new HikvisionSdkLock(
        nativeId,
        { controlDoor: async (doorNo, action) => void commands.push(`${doorNo} ${action}`) },
        1,
    );
    return { lock, commands };
}

test('a new lock reports Locked without sending any command', () => {
    const { lock, commands } = makeLock('a-lock-1');
    assert.equal(lock.lockState, LockState.Locked);
    assert.deepEqual(commands, []);
});

test('with no stored delay, a station unlock re-locks after the 4 s default with a real lock command', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { lock, commands } = makeLock('b-lock-1');
    lock.onUnlocked();
    assert.equal(lock.lockState, LockState.Unlocked);
    t.mock.timers.tick(3999);
    assert.deepEqual(commands, []);
    t.mock.timers.tick(1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(commands, ['1 close']);
    assert.equal(lock.lockState, LockState.Locked);
});

test('a stored 0 turns auto re-lock off', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { lock, commands } = makeLock('c-lock-1', '0');
    lock.onUnlocked();
    t.mock.timers.tick(600_000);
    assert.deepEqual(commands, []);
    assert.equal(lock.lockState, LockState.Unlocked);
});

test('a station "locked" event cancels the pending re-lock', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { lock, commands } = makeLock('d-lock-1');
    lock.onUnlocked();
    lock.onLocked();
    t.mock.timers.tick(10_000);
    assert.deepEqual(commands, []);
});

test('unlock() sends open, then re-locks after the stored delay', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { lock, commands } = makeLock('e-lock-1', '10');
    await lock.unlock();
    assert.deepEqual(commands, ['1 open']);
    t.mock.timers.tick(10_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(commands, ['1 open', '1 close']);
});

test('N1: unlock() cancels a pending re-lock before sending open', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const commands: string[] = [];
    let finishOpen = () => {};
    const lock = new HikvisionSdkLock(
        'n1-lock-1',
        {
            controlDoor: (doorNo, action) => {
                commands.push(`${doorNo} ${action}`);
                return action === 'open' ? new Promise<void>((resolve) => (finishOpen = resolve)) : Promise.resolve();
            },
        },
        1,
    );
    lock.onUnlocked(); // station unlock: re-lock due in 4 s
    t.mock.timers.tick(3_900);
    const unlocking = lock.unlock(); // slow open command still in flight when the old timer would fire
    t.mock.timers.tick(200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(commands, ['1 open'], 'the old re-lock must not send close during the open');
    finishOpen();
    await unlocking;
    assert.equal(lock.lockState, LockState.Unlocked);
    t.mock.timers.tick(4_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(commands, ['1 open', '1 close']);
});

const tickAsync = async (t: { mock: { timers: { tick(ms: number): void } } }, ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
};

test('R1: with re-lock off, a closed door after the relay open time (5 s default) reports Locked, no command', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { lock, commands } = makeLock('r1-lock-1', '0');
    lock.onUnlocked();
    lock.onDoorOpened();
    t.mock.timers.tick(6_000);
    lock.onDoorClosed();
    assert.equal(lock.lockState, LockState.Locked);
    assert.deepEqual(commands, []);
});

test('R1: a door closed before the relay open time has passed stays Unlocked until it has', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { lock } = makeLock('r1-lock-2', '0');
    lock.onUnlocked();
    lock.onDoorOpened();
    t.mock.timers.tick(2_000);
    lock.onDoorClosed(); // closed 2 s after the unlock; the relay is still energised
    assert.equal(lock.lockState, LockState.Unlocked);
    t.mock.timers.tick(2_999);
    assert.equal(lock.lockState, LockState.Unlocked);
    t.mock.timers.tick(1);
    assert.equal(lock.lockState, LockState.Locked, 'the relay open time has now passed and the door is still closed');
});

test('R1: a door reopened before the relay open time ends is not inferred Locked', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { lock } = makeLock('r1-lock-3', '0');
    lock.onUnlocked();
    lock.onDoorClosed();
    t.mock.timers.tick(1_000);
    lock.onDoorOpened();
    t.mock.timers.tick(10_000);
    assert.equal(lock.lockState, LockState.Unlocked);
});

test('R1: the relay open time follows the setting', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { lock } = makeLock('r1-lock-4', '0');
    await lock.putSetting(RELAY_OPEN_SETTING_KEY, '10');
    lock.onUnlocked();
    t.mock.timers.tick(6_000);
    lock.onDoorClosed();
    assert.equal(lock.lockState, LockState.Unlocked);
    t.mock.timers.tick(4_000);
    assert.equal(lock.lockState, LockState.Locked);
    await assert.rejects(lock.putSetting(RELAY_OPEN_SETTING_KEY, '0'), /1 to 255/);
});

test('R1: after an "always open" command a closed door is not Locked; close/resume ends it', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { lock } = makeLock('r1-lock-5', '0');
    lock.noteCommand('alwaysOpen');
    assert.equal(lock.lockState, LockState.Unlocked);
    lock.onUnlocked();
    t.mock.timers.tick(60_000);
    lock.onDoorClosed();
    assert.equal(lock.lockState, LockState.Unlocked);
    assert.ok(consoleLines.some((l) => l.includes('set to always open')));
    lock.noteCommand('open'); // a plain open does not end always-open mode
    lock.onDoorClosed();
    assert.equal(lock.lockState, LockState.Unlocked);
    lock.noteCommand('resume');
    lock.onDoorClosed();
    assert.equal(lock.lockState, LockState.Locked);
});

test('R1: a failed auto re-lock stays Unlocked with an error, and a closed door never masks it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    storageFor('r1-lock-6').setItem(AUTO_RELOCK_SETTING_KEY, '4');
    const lock = new HikvisionSdkLock(
        'r1-lock-6',
        {
            controlDoor: async (_doorNo, action) => {
                if (action === 'close') throw new Error('station did not answer');
            },
        },
        1,
    );
    consoleLines.length = 0;
    lock.onUnlocked();
    await tickAsync(t, 4_000);
    assert.equal(lock.lockState, LockState.Unlocked);
    assert.ok(consoleLines.some((l) => l.startsWith('error Auto re-lock of door 1 FAILED')));
    const settings = await lock.getSettings();
    assert.match(String(settings.find((s) => s.key === 'relockStatus')?.value), /^FAILED/);
    t.mock.timers.tick(60_000);
    lock.onDoorClosed();
    assert.equal(lock.lockState, LockState.Unlocked, 'the door contact must not hide the failed re-lock');
    assert.ok(consoleLines.some((l) => l.includes('last auto re-lock FAILED; still reporting Unlocked')));
    // Only a new unlock, a successful lock or the station's own lock event clears it.
    lock.onLocked();
    assert.equal(lock.lockState, LockState.Locked);
    assert.equal(
        (await lock.getSettings()).some((s) => s.key === 'relockStatus'),
        false,
    );
});

test('R1: while a re-lock is pending, a closed door leaves the real close command to the re-lock', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    const { lock, commands } = makeLock('r1-lock-7', '10');
    lock.onUnlocked();
    t.mock.timers.tick(6_000);
    lock.onDoorClosed();
    assert.equal(lock.lockState, LockState.Unlocked);
    await tickAsync(t, 4_000);
    assert.deepEqual(commands, ['1 close']);
    assert.equal(lock.lockState, LockState.Locked);
});

test('R1: with no known unlock time (e.g. after a restart) a closed door is not inferred Locked', () => {
    const { lock } = makeLock('r1-lock-8', '0');
    lock.lockState = LockState.Unlocked;
    lock.onDoorClosed();
    assert.equal(lock.lockState, LockState.Unlocked);
});

test('an imported delay is seeded only when the lock has none', () => {
    const fresh = makeLock('f-lock-1');
    fresh.lock.seedAutoRelockDelay('15');
    assert.equal(storageFor('f-lock-1').getItem(AUTO_RELOCK_SETTING_KEY), '15');
    const existing = makeLock('g-lock-1', '7');
    existing.lock.seedAutoRelockDelay('15');
    assert.equal(storageFor('g-lock-1').getItem(AUTO_RELOCK_SETTING_KEY), '7');
});

test('saving an invalid delay is rejected and blank keeps following the default', async () => {
    const { lock } = makeLock('h-lock-1', '9');
    await assert.rejects(lock.putSetting(AUTO_RELOCK_SETTING_KEY, 'abc'), /Auto re-lock must be/);
    await lock.putSetting(AUTO_RELOCK_SETTING_KEY, '');
    assert.equal(storageFor('h-lock-1').getItem(AUTO_RELOCK_SETTING_KEY), '');
    const [setting] = await lock.getSettings();
    assert.equal(setting.value, undefined);
    assert.equal(setting.placeholder, '4 (default)');
    assert.ok(consoleLines.every((line) => !line.includes('password')));
});
