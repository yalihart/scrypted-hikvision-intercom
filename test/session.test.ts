import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fail, ok, sdkError } from '../src/sdk/errors';
import { ExceptionType } from '../src/sdk/constants';
import { DeviceSession } from '../src/session';
import { FakeSdkHost, FakeTimers, flush, recordingConsole } from './helpers/fakes';

const LOGIN = { address: '192.168.1.20', port: 8000, username: 'admin', password: 'test-only-pw' };

function setup() {
    const host = new FakeSdkHost();
    const timers = new FakeTimers();
    const console = recordingConsole();
    const session = new DeviceSession(host, LOGIN, console, { timers: { ...timers, now: () => timers.now } });
    return { host, timers, console, session };
}

test('start logs in and arms the alarm channel', async () => {
    const { host, session } = setup();
    session.start();
    await flush();
    assert.deepEqual(host.calls, ['login 192.168.1.20', 'arm 0']);
    assert.equal(session.status.state, 'connected');
});

test('concurrent operations share one login (single-flight)', async () => {
    const { host, session } = setup();
    const results = await Promise.all([1, 2, 3].map(() => session.withUser(async (userId) => ok(userId))));
    assert.deepEqual(
        results.map((r) => r.ok && r.value),
        [0, 0, 0],
    );
    assert.equal(host.calls.filter((c) => c.startsWith('login')).length, 1);
});

test('a wrong password is not retried, so the account is not locked', async () => {
    const { host, timers, session, console } = setup();
    host.loginResults.push(fail(sdkError('NET_DVR_Login_V40', 1)));
    session.start();
    await flush();
    assert.equal(session.status.state, 'auth-failed');
    timers.advance(3_600_000);
    await flush();
    assert.equal(host.calls.filter((c) => c.startsWith('login')).length, 1);
    const result = await session.withUser(async () => ok(1));
    assert.equal(result.ok, false);
    assert.equal(host.calls.filter((c) => c.startsWith('login')).length, 1);
    assert.ok(console.lines.every((line) => !line.includes('test-only-pw')));
});

test('changing the settings clears an auth failure and logs in again', async () => {
    const { host, session } = setup();
    host.loginResults.push(fail(sdkError('NET_DVR_Login_V40', 1)));
    session.start();
    await flush();
    await session.updateConfig({ ...LOGIN, password: 'fixed-pw' });
    await flush();
    assert.equal(session.status.state, 'connected');
});

test('network failures back off 5 s, 10 s, 20 s ...', async () => {
    const { host, timers, session } = setup();
    for (let i = 0; i < 3; i++) host.loginResults.push(fail(sdkError('NET_DVR_Login_V40', 7)));
    session.start();
    await flush();
    const logins = () => host.calls.filter((c) => c.startsWith('login')).length;
    assert.equal(logins(), 1);
    timers.advance(4_999);
    await flush();
    assert.equal(logins(), 1);
    timers.advance(1);
    await flush();
    assert.equal(logins(), 2);
    timers.advance(10_000);
    await flush();
    assert.equal(logins(), 3);
    timers.advance(19_999);
    await flush();
    assert.equal(logins(), 3);
    timers.advance(1);
    await flush();
    assert.equal(logins(), 4);
    assert.equal(session.status.state, 'connected');
});

test('a lost login is re-established once and the operation retried', async () => {
    const { host, session } = setup();
    let attempts = 0;
    const result = await session.withUser(async (userId) => {
        attempts++;
        return attempts === 1 ? fail(sdkError('NET_DVR_GetDVRConfig', 47)) : ok(userId);
    });
    assert.deepEqual(result, ok(1));
    assert.deepEqual(host.calls, [
        'login 192.168.1.20',
        'arm 0',
        'disarm 100',
        'logout 0',
        'login 192.168.1.20',
        'arm 1',
    ]);
});

test('alarms for this login are delivered; other logins are ignored', async () => {
    const { host, session } = setup();
    const seen: number[] = [];
    session.onAlarm((alarm) => seen.push(alarm.command));
    session.start();
    await flush();
    host.emitAlarm({ kind: 'alarm', userId: 0, command: 0x1133, bytes: new Uint8Array() });
    host.emitAlarm({ kind: 'alarm', userId: 5, command: 0x4000, bytes: new Uint8Array() });
    assert.deepEqual(seen, [0x1133]);
});

test('a worker restart forgets the handles and reconnects after the backoff', async () => {
    const { host, timers, session } = setup();
    session.start();
    await flush();
    host.emitReset('worker crashed');
    assert.equal(session.status.state, 'retrying');
    timers.advance(5_000);
    await flush();
    assert.equal(session.status.state, 'connected');
    // No logout or disarm for the dead worker's handles.
    assert.deepEqual(host.calls, ['login 192.168.1.20', 'arm 0', 'login 192.168.1.20', 'arm 1']);
});

test('stop disarms, then logs out, and stays stopped', async () => {
    const { host, timers, session } = setup();
    session.start();
    await flush();
    await session.stop();
    assert.deepEqual(host.calls.slice(-2), ['disarm 100', 'logout 0']);
    timers.advance(600_000);
    await flush();
    assert.equal(session.status.state, 'stopped');
    assert.equal(host.calls.filter((c) => c.startsWith('login')).length, 1);
});

test('S3: beforeArm runs after login and before the alarm channel is armed, on every connect', async () => {
    const host = new FakeSdkHost();
    const timers = new FakeTimers();
    const session = new DeviceSession(host, LOGIN, recordingConsole(), {
        timers: { ...timers, now: () => timers.now },
        beforeArm: async (userId) => void host.calls.push(`beforeArm ${userId}`),
    });
    session.start();
    await flush();
    assert.deepEqual(host.calls, ['login 192.168.1.20', 'beforeArm 0', 'arm 0']);
    host.emitReset('worker restarted');
    timers.advance(5_000);
    await flush();
    assert.deepEqual(host.calls.slice(-3), ['login 192.168.1.20', 'beforeArm 1', 'arm 1']);
});

test('R3: afterArm runs once the alarm channel is armed, and alarms reach listeners only after it', async () => {
    const host = new FakeSdkHost();
    const seen: string[] = [];
    const session = new DeviceSession(host, LOGIN, recordingConsole(), {
        beforeArm: async (userId) => void seen.push(`beforeArm ${userId}`),
        afterArm: (userId) => void seen.push(`afterArm ${userId} after ${host.calls.at(-1)}`),
    });
    session.onAlarm(() => seen.push('alarm'));
    host.emitAlarm({ kind: 'alarm', userId: 0, command: 0x4000, bytes: new Uint8Array(4) }); // before arming: dropped
    session.start();
    await flush();
    host.emitAlarm({ kind: 'alarm', userId: 0, command: 0x4000, bytes: new Uint8Array(4) });
    assert.deepEqual(seen, ['beforeArm 0', 'afterArm 0 after arm 0', 'alarm']);
});

test('S3: a failing beforeArm is logged and the session still arms', async () => {
    const host = new FakeSdkHost();
    const console = recordingConsole();
    const session = new DeviceSession(host, LOGIN, console, {
        beforeArm: async () => {
            throw new Error('clock read failed');
        },
    });
    session.start();
    await flush();
    assert.equal(session.status.state, 'connected');
    assert.ok(console.lines.some((line) => line.includes('Preparing to arm failed: clock read failed')));
});

test('S2: an SDK alarm-channel reconnect is reported so the replay window can reopen', async () => {
    const { host, session } = setup();
    let rearmed = 0;
    session.onAlarmRearmed(() => rearmed++);
    session.start();
    await flush();
    host.emitException({ kind: 'exception', type: ExceptionType.AlarmReconnect, userId: 0, handle: 100 });
    host.emitException({ kind: 'exception', type: ExceptionType.AlarmReconnect, userId: 9, handle: 100 });
    assert.equal(rearmed, 1);
});
