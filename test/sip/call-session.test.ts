import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SipCallSession, type SipCallHangupReason, type TimerHandle } from '../../src/sip/call-session';

function createFakeTimers() {
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const api = {
        now: () => now,
        setTimeout(fn: () => void, ms: number): TimerHandle {
            const id = nextId++;
            timers.set(id, { at: now + Math.max(0, ms), fn });
            return id as unknown as TimerHandle;
        },
        clearTimeout(handle: TimerHandle) {
            timers.delete(handle as unknown as number);
        },
        tick(ms: number) {
            const target = now + ms;
            for (;;) {
                let next: { id: number; at: number; fn: () => void } | undefined;
                for (const [id, timer] of timers) {
                    if (timer.at <= target && (!next || timer.at < next.at)) next = { id, ...timer };
                }
                if (!next) {
                    now = target;
                    return;
                }
                now = next.at;
                timers.delete(next.id);
                next.fn();
            }
        },
    };
    return api;
}

function sessionWith(hangups: SipCallHangupReason[], timers = createFakeTimers()) {
    const session = new SipCallSession({
        hangup: (reason) => {
            hangups.push(reason);
        },
        timers,
    });
    return { session, timers, hangups };
}

test('mute and resume within one call does not hang up', () => {
    const { session, timers, hangups } = sessionWith([]);
    session.start({ hangupAfterViewClosedSec: 10, maxCallLengthSec: 180 });
    const view = session.streamOpened();
    session.mute();
    assert.equal(session.isActive, true);
    assert.equal(session.isMuted, true);
    session.unmute();
    assert.equal(session.isMuted, false);
    timers.tick(30_000);
    assert.equal(session.isActive, true);
    assert.deepEqual(hangups, []);
    view.close();
    session.end();
});

test('view closed, then grace expiry hangs up', () => {
    const { session, timers, hangups } = sessionWith([]);
    session.start({ hangupAfterViewClosedSec: 10, maxCallLengthSec: 0 });
    const view = session.streamOpened();
    view.close();
    timers.tick(9_999);
    assert.equal(session.isActive, true);
    assert.deepEqual(hangups, []);
    timers.tick(1);
    assert.equal(session.isActive, false);
    assert.deepEqual(hangups, ['view-closed']);
});

test('reopening within the grace period keeps the call', () => {
    const { session, timers, hangups } = sessionWith([]);
    session.start({ hangupAfterViewClosedSec: 10, maxCallLengthSec: 0 });
    const first = session.streamOpened();
    first.close();
    timers.tick(9_000);
    const second = session.streamOpened();
    timers.tick(20_000);
    assert.equal(session.isActive, true);
    assert.deepEqual(hangups, []);
    second.close();
    timers.tick(10_000);
    assert.deepEqual(hangups, ['view-closed']);
});

test('the max-call-length timeout hangs up an active call', () => {
    const { session, timers, hangups } = sessionWith([]);
    session.start({ hangupAfterViewClosedSec: 10, maxCallLengthSec: 180 });
    session.streamOpened();
    timers.tick(179_000);
    assert.equal(session.isActive, true);
    timers.tick(1_000);
    assert.equal(session.isActive, false);
    assert.deepEqual(hangups, ['max-call-length']);
});

test('max call length of 0 disables the timer', () => {
    const { session, timers, hangups } = sessionWith([]);
    session.start({ hangupAfterViewClosedSec: 10, maxCallLengthSec: 0 });
    session.streamOpened();
    timers.tick(1_000_000);
    assert.equal(session.isActive, true);
    assert.deepEqual(hangups, []);
    session.end();
});

test('a remote or API end clears timers and does not hang up again', () => {
    const { session, timers, hangups } = sessionWith([]);
    session.start({ hangupAfterViewClosedSec: 10, maxCallLengthSec: 180 });
    const view = session.streamOpened();
    view.close();
    session.end();
    timers.tick(200_000);
    assert.deepEqual(hangups, []);
    assert.equal(session.isActive, false);
});

test('a zero grace period hangs up as soon as the last stream closes', () => {
    const { session, timers, hangups } = sessionWith([]);
    session.start({ hangupAfterViewClosedSec: 0, maxCallLengthSec: 0 });
    const view = session.streamOpened();
    view.close();
    timers.tick(0);
    assert.deepEqual(hangups, ['view-closed']);
});
