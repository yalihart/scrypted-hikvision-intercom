import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { decodeAlarm, MAX_RING_MS, MotionTracker, RingTracker, REPLAY_WINDOW_MS, ReplayGuard } from '../src/events';
import { decodeIntercomAlarm, decodeIntercomEvent } from '../src/sdk/structs';
import { AlarmCommand } from '../src/sdk/constants';
import { FakeTimers } from './helpers/fakes';

interface Fixture {
    name: string;
    command: number;
    length: number;
    hex: string;
    expect: unknown;
    time?: string;
}

const fixtures: Fixture[] = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', 'alarms-kv9503.json'), 'utf8'),
).alarms;

/** The recorded prefix, zero-filled to the recorded payload length. */
function payload(fixture: Fixture): Uint8Array {
    const bytes = Buffer.alloc(fixture.length);
    Buffer.from(fixture.hex, 'hex').copy(bytes);
    return bytes;
}

for (const fixture of fixtures) {
    test(`recorded KV9503 alarm: ${fixture.name}`, () => {
        const decoded = decodeAlarm(fixture.command, payload(fixture));
        assert.deepEqual(decoded.event ?? null, fixture.expect);
        assert.ok(decoded.description.length > 0);
        if (fixture.time) assert.match(decoded.description, new RegExp(fixture.time));
    });
}

test('the recorded unlock log names Door1 and lock index 0', () => {
    const unlock = fixtures.find((f) => f.name.includes('unlock log'))!;
    const event = decodeIntercomEvent(payload(unlock));
    assert.equal(event.unlock?.lockIndex, 0);
    assert.equal(event.unlock?.lockName, 'Door1');
    assert.equal(event.unlock?.unlockType, 8);
    assert.match(decodeAlarm(unlock.command, payload(unlock)).description, /Door 1 \(Door1\) unlocked by face/);
});

test('ring and dismiss alarm types map to ring and ring-ended', () => {
    const base = payload(fixtures[0]);
    const ring = Buffer.from(base);
    ring[44] = 17;
    const dismiss = Buffer.from(base);
    dismiss[44] = 18;
    assert.equal(decodeIntercomAlarm(ring).alarmType, 17);
    assert.deepEqual(decodeAlarm(0x1133, ring).event, { kind: 'ring' });
    assert.deepEqual(decodeAlarm(0x1133, dismiss).event, { kind: 'ring-ended' });
});

test('a closed magnetic door status maps to door-closed', () => {
    const open = fixtures.find((f) => f.name.includes('magnetic'))!;
    const closed = Buffer.from(payload(open));
    closed[48] = 0;
    assert.deepEqual(decodeAlarm(0x1132, closed).event, { kind: 'door-closed', doorNo: 1 });
});

test('short and unknown payloads do not throw', () => {
    assert.doesNotThrow(() => decodeAlarm(0x1133, new Uint8Array(4)));
    assert.doesNotThrow(() => decodeAlarm(0x1132, new Uint8Array(0)));
    assert.doesNotThrow(() => decodeAlarm(0x5002, new Uint8Array(8)));
    assert.equal(decodeAlarm(0x9999, new Uint8Array(3)).event, undefined);
});

test('motion turns on after the configured pings and off after the timeout', () => {
    const timers = new FakeTimers();
    const changes: boolean[] = [];
    const motion = new MotionTracker(
        () => ({ pingsNeeded: 2, timeoutMs: 10_000 }),
        (on) => changes.push(on),
        timers,
    );
    motion.motion();
    assert.deepEqual(changes, []);
    motion.motion();
    assert.deepEqual(changes, [true]);
    timers.advance(9_000);
    motion.motion(); // extends the timeout, no duplicate "on"
    timers.advance(9_000);
    assert.deepEqual(changes, [true]);
    timers.advance(1_000);
    assert.deepEqual(changes, [true, false]);
});

test('a ring ends on its own after the safety timeout', () => {
    const timers = new FakeTimers();
    const changes: boolean[] = [];
    const ring = new RingTracker((on) => changes.push(on), timers);
    ring.set(true);
    ring.set(true);
    assert.equal(ring.isRinging, true);
    timers.advance(MAX_RING_MS);
    assert.deepEqual(changes, [true, false]);
    assert.equal(timers.pending, 0);
});

// Host clock: 2026-11-23 18:51:00 Israel time (16:51 UTC).
const NOW = Date.UTC(2026, 10, 23, 16, 51, 0);
const at = (hour: number, minute: number, second: number) => ({ year: 2026, month: 11, day: 23, hour, minute, second });

test('S2: inside the replay window, events older than 30 s by the device clock are replays', () => {
    const guard = new ReplayGuard(() => NOW);
    guard.open();
    guard.setDeviceClock('2026-11-23T18:51:03+02:00');
    assert.equal(guard.check(at(18, 34, 34)), 'replayed', 'the 17-minute-old unlock replayed by the KV9503');
    assert.equal(guard.check(at(18, 50, 50)), 'accept', 'a live event');
    assert.equal(guard.check(at(18, 51, 5)), 'accept', 'slightly in the future');
});

test('S2: after the 15 s window every event is live, even after the clock jumps back an hour (DST fall-back)', () => {
    let now = NOW;
    const guard = new ReplayGuard(() => now);
    guard.open();
    guard.setDeviceClock('2026-11-23T18:51:00+02:00');
    now += REPLAY_WINDOW_MS;
    assert.equal(guard.inWindow, false);
    // The device clock fell back one hour, so a live event is stamped 17:51.
    assert.equal(guard.check(at(17, 51, 15)), 'accept');
    assert.equal(guard.check(undefined), 'accept');
});

test('R3: each open() starts a new window and keeps the last good clock offset', () => {
    let now = NOW;
    const guard = new ReplayGuard(() => now);
    assert.equal(guard.setDeviceClock('2026-11-23T18:51:00+02:00'), true);
    guard.open();
    now += 60_000; // 18:52:00 on the device
    guard.open(); // the SDK re-armed after a drop
    assert.equal(guard.inWindow, true);
    assert.equal(guard.setDeviceClock(undefined), false, 'the re-read failed');
    assert.equal(guard.setDeviceClock('garbage'), false);
    assert.equal(guard.hasClock, true);
    assert.equal(guard.check(at(18, 51, 55)), 'accept', 'judged with the last good offset');
    assert.equal(guard.check(at(18, 40, 0)), 'replayed');
});

test('R3: the window is timed from open() (arming complete), not from the clock read', () => {
    let now = NOW;
    const guard = new ReplayGuard(() => now);
    guard.setDeviceClock('2026-11-23T18:51:00+02:00'); // read before arming
    now += 4_000; // arming took 4 s
    assert.equal(guard.inWindow, false);
    guard.open();
    now += REPLAY_WINDOW_MS - 1;
    assert.equal(guard.inWindow, true, 'a replay 14.999 s after arming is still judged');
    assert.equal(guard.check(at(18, 30, 0)), 'replayed');
    now += 1;
    assert.equal(guard.inWindow, false);
});

test('S3: with no clock reading, every timestamped event in the window is dropped (a UTC host would accept replays)', () => {
    const guard = new ReplayGuard(() => NOW);
    guard.open();
    guard.setDeviceClock(undefined);
    assert.equal(guard.check(at(18, 34, 34)), 'suppressed');
    assert.equal(guard.check(at(18, 50, 59)), 'suppressed');
});

test('N3: motion (no timestamp) is suppressed during the replay window only', () => {
    let now = NOW;
    const guard = new ReplayGuard(() => now);
    guard.open();
    guard.setDeviceClock('2026-11-23T18:51:00+02:00');
    assert.equal(guard.check(undefined), 'suppressed');
    assert.equal(guard.check({ year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 }), 'suppressed');
    now += REPLAY_WINDOW_MS + 1;
    assert.equal(guard.check(undefined), 'accept');
});

test('before any arm the guard accepts everything', () => {
    assert.equal(new ReplayGuard(() => NOW).check(at(1, 0, 0)), 'accept');
});

test('decoded intercom alarms carry the device timestamp', () => {
    const decoded = decodeAlarm(fixtures[0].command, payload(fixtures[0]));
    assert.deepEqual(decoded.time, { year: 2026, month: 11, day: 23, hour: 18, minute: 18, second: 29 });
});

test('R1: ACS remote door commands (3, 0x400-0x403) are decoded so "always open" is known', () => {
    const acs = (minor: number, doorNo: number) => {
        const b = Buffer.alloc(244);
        b.writeUInt32LE(3, 4);
        b.writeUInt32LE(minor, 8);
        [2026, 11, 23, 18, 51, 0].forEach((v, i) => b.writeUInt32LE(v, 12 + i * 4));
        b.writeUInt32LE(doorNo, 240);
        return b;
    };
    const alwaysOpen = decodeAlarm(AlarmCommand.Acs, acs(0x402, 2));
    assert.deepEqual(alwaysOpen.event, { kind: 'door-command', doorNo: 2, command: 'alwaysOpen' });
    assert.equal(alwaysOpen.description, 'Door 2: remote alwaysOpen command at 2026-11-23 18:51:00');
    assert.equal(alwaysOpen.time?.hour, 18);
    assert.deepEqual(decodeAlarm(AlarmCommand.Acs, acs(0x401, 1)).event, {
        kind: 'door-command',
        doorNo: 1,
        command: 'close',
    });
    assert.equal(decodeAlarm(AlarmCommand.Acs, acs(0x404, 1)).event, undefined);
});
