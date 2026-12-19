import { consoleLines, storageFor } from './helpers/scrypted';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AUTO_RELOCK_SETTING_KEY } from '../src/auto-relock';
import {
    callStatusPollPlan,
    HikvisionSdkDoorbell,
    TALK_POLL_BACKOFF_MS,
    TALK_POLL_MS,
    TALK_POLL_TIMEOUT_MS,
} from '../src/doorbell';
import { ok } from '../src/sdk/errors';
import { FakeSdkHost, flush } from './helpers/fakes';
import { ExceptionType } from '../src/sdk/constants';
import { fail, hostError } from '../src/sdk/errors';

const fixtures: Array<{ name: string; command: number; length: number; hex: string }> = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', 'alarms-kv9503.json'), 'utf8'),
).alarms;
const forced = fixtures.find((f) => f.name.includes('opened by force'))!; // stamped 2026-11-23 18:18:29
/** The recorded "door opened by force" alarm, optionally re-stamped with another time. */
const bytes = (time?: { hour: number; minute: number; second: number }) => {
    const b = Buffer.alloc(forced.length);
    Buffer.from(forced.hex, 'hex').copy(b);
    if (time) {
        b[8] = time.hour;
        b[9] = time.minute;
        b[10] = time.second;
    }
    return b;
};

function makeDoorbell(nativeId: string, deviceTime: string | undefined) {
    const storage = storageFor(nativeId);
    storage.setItem('ip', '192.0.2.10');
    storage.setItem('username', 'admin');
    storage.setItem('password', 'test-only');
    storage.setItem('ringSource', 'Alarm events'); // no polling timer in this test
    const host = new FakeSdkHost();
    host.isapiHandler = (request) =>
        request.path === '/ISAPI/System/time' && deviceTime
            ? ok({ status: '', body: `<TimeInfo><localTime>${deviceTime}</localTime></TimeInfo>` })
            : ok({ status: '', body: '' });
    const doorbell = new HikvisionSdkDoorbell(nativeId, { host, sdkStatus: () => 'test' });
    return { doorbell, host };
}

test('S3: the doorbell reads the device clock after login and before arming', async () => {
    const { doorbell, host } = makeDoorbell('db1', '2026-11-23T18:51:00+02:00');
    await flush();
    assert.deepEqual(host.calls.slice(0, 3), ['login 192.0.2.10', 'isapi GET /ISAPI/System/time', 'arm 0']);
    await doorbell.release();
});

test('S3: a replayed alarm right after arming is ignored, a live one is acted on', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 23, 16, 51, 0) });
    const { doorbell, host } = makeDoorbell('db2', '2026-11-23T18:51:00+02:00');
    await flush();
    consoleLines.length = 0;
    host.emitAlarm({ kind: 'alarm', userId: 0, command: forced.command, bytes: bytes() });
    host.emitAlarm({
        kind: 'alarm',
        userId: 0,
        command: forced.command,
        bytes: bytes({ hour: 18, minute: 50, second: 58 }),
    });
    assert.deepEqual(consoleLines, [
        'info Ignored replayed event: Door opened by force at 2026-11-23 18:18:29',
        'info Door opened by force at 2026-11-23 18:50:58',
    ]);
    await doorbell.release();
});

test('S3: if the clock cannot be read, events in the replay window are dropped', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 23, 16, 51, 0) });
    const { doorbell, host } = makeDoorbell('db3', undefined);
    await flush();
    assert.ok(consoleLines.some((l) => l.includes('Could not read the doorbell clock')));
    consoleLines.length = 0;
    host.emitAlarm({
        kind: 'alarm',
        userId: 0,
        command: forced.command,
        bytes: bytes({ hour: 18, minute: 50, second: 58 }),
    });
    host.emitAlarm({ kind: 'alarm', userId: 0, command: 0x4000, bytes: Buffer.from([3, 0, 0, 0]) });
    assert.deepEqual(consoleLines, [
        'info Ignored possibly replayed event: Door opened by force at 2026-11-23 18:50:58',
        'info Ignored possibly replayed event: Motion detected',
    ]);
    await doorbell.release();
});

test('R4: call status keeps being polled during talk, slower and with a short timeout', () => {
    assert.deepEqual(callStatusPollPlan('connected', false, false), { intervalMs: 1000 });
    assert.deepEqual(callStatusPollPlan('connected', true, false), {
        intervalMs: TALK_POLL_MS,
        timeoutMs: TALK_POLL_TIMEOUT_MS,
    });
    assert.deepEqual(callStatusPollPlan('connected', true, true), {
        intervalMs: TALK_POLL_BACKOFF_MS,
        timeoutMs: TALK_POLL_TIMEOUT_MS,
    });
    assert.equal(callStatusPollPlan('retrying', false, false), undefined);
    assert.ok(TALK_POLL_TIMEOUT_MS < 1000);
});

test('R4: during talk a hang-up at the station clears ringing, and a new ring is seen', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2026, 10, 23, 16, 51, 0) });
    const nativeId = 'db-r4';
    const { doorbell, host } = makeDoorbell(nativeId, '2026-11-23T18:51:00+02:00');
    storageFor(nativeId).setItem('ringSource', 'Alarm events + call status polling');
    let station = 'ring';
    const clock = host.isapiHandler;
    host.isapiHandler = (request) =>
        request.path.startsWith('/ISAPI/VideoIntercom/callStatus')
            ? ok({ status: '', body: JSON.stringify({ CallStatus: { status: station } }) })
            : clock(request);
    await doorbell.putSetting('ringSource', 'Alarm events + call status polling');
    await flush();
    // Talk is running (stand-in for an active TalkSession).
    (doorbell as unknown as { talk: { active: boolean; stop(): Promise<void> } }).talk = {
        active: true,
        stop: async () => {},
    };
    const polls = () => host.isapiRequests.filter((r) => r.path.includes('callStatus'));
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(doorbell.binaryState, true, 'ringing seen during talk');
    assert.equal(polls().at(-1)?.timeoutMs, TALK_POLL_TIMEOUT_MS);
    station = 'idle'; // hung up at the station
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(doorbell.binaryState, true, 'next talk poll is 2 s after the last');
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(doorbell.binaryState, false, 'the hang-up clears HomeKit ringing');
    station = 'ring';
    t.mock.timers.tick(2000);
    await flush();
    assert.equal(doorbell.binaryState, true, 'a new ring is seen');
    const talkPolls = polls().length;
    // A failing poll during talk backs off to 10 s.
    station = '';
    t.mock.timers.tick(2000);
    await flush();
    t.mock.timers.tick(8000);
    await flush();
    assert.equal(polls().length, talkPolls + 1);
    t.mock.timers.tick(2000);
    await flush();
    assert.equal(polls().length, talkPolls + 2);
    await doorbell.release();
});

test('R3: when the SDK re-arms by itself and the clock re-read fails, the last good clock is kept', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 23, 16, 51, 0) });
    const { doorbell, host } = makeDoorbell('db-r3', '2026-11-23T18:51:00+02:00');
    await flush();
    t.mock.timers.tick(60_000); // 18:52:00 on the device, first window long over
    host.isapiHandler = () => fail(hostError('isapi', 'timeout'));
    host.emitException({ kind: 'exception', type: ExceptionType.AlarmReconnect, userId: 0, handle: 0 });
    await flush();
    consoleLines.length = 0;
    host.emitAlarm({ kind: 'alarm', userId: 0, command: forced.command, bytes: bytes() }); // 18:18:29
    host.emitAlarm({
        kind: 'alarm',
        userId: 0,
        command: forced.command,
        bytes: bytes({ hour: 18, minute: 51, second: 58 }),
    });
    assert.deepEqual(consoleLines, [
        'info Ignored replayed event: Door opened by force at 2026-11-23 18:18:29',
        'info Door opened by force at 2026-11-23 18:51:58',
    ]);
    await doorbell.release();
});

test('R1: station unlock then door contact closed after the relay time reports the door 1 lock Locked', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 10, 23, 16, 51, 0) });
    const nativeId = 'db-r1';
    storageFor(`${nativeId}-lock-1`).setItem(AUTO_RELOCK_SETTING_KEY, '0'); // re-lock off
    storageFor(nativeId).setItem('providedDevices', JSON.stringify(['Locks']));
    const { doorbell, host } = makeDoorbell(nativeId, '2026-11-23T18:51:00+02:00');
    await flush();
    await flush();
    t.mock.timers.tick(20_000); // past the replay window: events are live
    const stamp = (name: string, second: number, mutate?: (b: Buffer) => void) => {
        const f = fixtures.find((x) => x.name.includes(name))!;
        const b = Buffer.alloc(f.length);
        Buffer.from(f.hex, 'hex').copy(b);
        b[8] = 18;
        b[9] = 51;
        b[10] = second;
        mutate?.(b);
        return { kind: 'alarm' as const, userId: 0, command: f.command, bytes: b };
    };
    const lock = (
        doorbell as unknown as { children: { lock(n: number): { lockState?: string } | undefined } }
    ).children.lock(1);
    assert.ok(lock, 'the door 1 lock exists');
    host.emitAlarm(stamp('unlock log', 20));
    assert.equal(lock.lockState, 'Unlocked');
    host.emitAlarm(stamp('magnetic', 21)); // door opened
    t.mock.timers.tick(6_000);
    host.emitAlarm(stamp('magnetic', 27, (b) => (b[48] = 0))); // door closed 6 s after the unlock
    assert.equal(lock.lockState, 'Locked');
    assert.equal(host.calls.filter((c) => c.startsWith('gateway')).length, 0, 'no lock command was sent');
    await doorbell.release();
});
