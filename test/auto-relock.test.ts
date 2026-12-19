import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    AUTO_RELOCK_DEFAULT_SECONDS,
    AUTO_RELOCK_OFF,
    AutoRelockTimer,
    autoRelockSettingDescription,
    resolveAutoRelockDelay,
    validateAutoRelockDelayInput,
} from '../src/auto-relock';

test('unset or blank means the 4 s default (the old plugin defaulted to off)', () => {
    assert.equal(AUTO_RELOCK_DEFAULT_SECONDS, 4);
    for (const raw of [undefined, null, '', '   ']) assert.deepEqual(resolveAutoRelockDelay(raw), { seconds: 4 });
});

test('a stored 0 turns auto re-lock off without a warning', () => {
    assert.deepEqual(resolveAutoRelockDelay('0'), { seconds: AUTO_RELOCK_OFF });
    assert.deepEqual(resolveAutoRelockDelay(0), { seconds: AUTO_RELOCK_OFF });
});

test('valid stored delays are used as-is', () => {
    for (const [raw, seconds] of [
        ['1', 1],
        [' 30 ', 30],
        ['300', 300],
        [60, 60],
    ] as const) {
        assert.deepEqual(resolveAutoRelockDelay(raw), { seconds });
    }
});

test('unusable stored values turn auto re-lock off and name the bad value', () => {
    for (const raw of ['abc', '-1', '2.5', '301', true, {}]) {
        const resolved = resolveAutoRelockDelay(raw);
        assert.equal(resolved.seconds, AUTO_RELOCK_OFF);
        assert.match(resolved.warning ?? '', /Invalid auto re-lock delay/);
    }
});

test('saving blank restores the default, 0 is off, and bad input is rejected', () => {
    assert.deepEqual(validateAutoRelockDelayInput(''), { ok: true, seconds: 4 });
    assert.deepEqual(validateAutoRelockDelayInput('0'), { ok: true, seconds: 0 });
    assert.deepEqual(validateAutoRelockDelayInput(120), { ok: true, seconds: 120 });
    for (const raw of ['x', '-3', '1.5', '1000']) assert.equal(validateAutoRelockDelayInput(raw).ok, false);
});

test('the description explains the default and warns about a bad stored value', () => {
    assert.match(autoRelockSettingDescription(''), /default \(4 s\)/);
    assert.match(autoRelockSettingDescription('abc'), /Warning: Invalid auto re-lock delay "abc"/);
});

test('the timer fires after its delay, re-arming resets it, and cancel stops it', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fires: string[] = [];
    const timer = new AutoRelockTimer();
    const record = (name: string) => () => void fires.push(name);
    timer.arm(4, record('first'));
    t.mock.timers.tick(2000);
    timer.arm(4, record('second'));
    t.mock.timers.tick(3999);
    assert.deepEqual(fires, []);
    t.mock.timers.tick(1);
    assert.deepEqual(fires, ['second']);
    timer.arm(4, record('third'));
    timer.cancel();
    t.mock.timers.tick(10_000);
    assert.deepEqual(fires, ['second']);
    assert.equal(timer.isArmed, false);
});
