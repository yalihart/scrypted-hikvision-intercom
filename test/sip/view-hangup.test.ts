import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IGNORE_RAPID_INTERCOM_STOP_MS, IntercomHangupGate } from '../../src/sip/view-hangup';
import { SipCallSession, type SipCallHangupReason, type TimerHandle } from '../../src/sip/call-session';

test('a stopIntercom immediately after startIntercom does not arm hang-up (Press #5)', () => {
    let now = 1_000;
    const gate = new IntercomHangupGate(() => now);
    gate.onStartIntercom();
    now += 100;
    assert.equal(gate.onStopIntercom(), 'ignore');
    now += IGNORE_RAPID_INTERCOM_STOP_MS;
    // No second start; a later stop (view closed after talk had been up) does hang up.
    gate.onStartIntercom();
    now += IGNORE_RAPID_INTERCOM_STOP_MS + 1;
    assert.equal(gate.onStopIntercom(), 'close-view');
});

test('stopIntercom after a successful talk period closes the view and grace hangs up', () => {
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let nextId = 1;
    const hangups: SipCallHangupReason[] = [];
    const session = new SipCallSession({
        hangup: (reason) => {
            hangups.push(reason);
        },
        timers: {
            setTimeout(fn: () => void, ms: number): TimerHandle {
                const id = nextId++;
                timers.set(id, { at: now + ms, fn });
                return id as unknown as TimerHandle;
            },
            clearTimeout(handle: TimerHandle) {
                timers.delete(handle as unknown as number);
            },
        },
    });
    const gate = new IntercomHangupGate(() => now);
    session.start({ hangupAfterViewClosedSec: 3, maxCallLengthSec: 0 });
    gate.onStartIntercom();
    const view = session.streamOpened();
    now += 100;
    assert.equal(gate.onStopIntercom(), 'ignore');
    now += 10_000;
    gate.onStartIntercom();
    now += IGNORE_RAPID_INTERCOM_STOP_MS + 1;
    assert.equal(gate.onStopIntercom(), 'close-view');
    view.close();
    assert.deepEqual(hangups, []);
    now += 2_999;
    for (const [id, t] of [...timers]) {
        if (t.at <= now) {
            timers.delete(id);
            t.fn();
        }
    }
    assert.deepEqual(hangups, []);
    now += 1;
    for (const [id, t] of [...timers]) {
        if (t.at <= now) {
            timers.delete(id);
            t.fn();
        }
    }
    assert.deepEqual(hangups, ['view-closed']);
});
