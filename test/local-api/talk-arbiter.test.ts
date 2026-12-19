import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiTalkOwner, TalkArbiter } from '../../src/local-api/talk-arbiter';
import type { TalkStatus } from '../../src/local-api/types';

test('single-owner talk lease: API contention returns 409 busy owner, release frees it', () => {
    const changes: TalkStatus[] = [];
    const arbiter = new TalkArbiter({
        idleMs: 0,
        onChange: (s) => changes.push(s),
    });

    assert.deepEqual(arbiter.status(), { owner: 'none', route: 'none' });
    assert.deepEqual(arbiter.acquire(apiTalkOwner('s1'), 'sdk'), { ok: true });
    assert.deepEqual(arbiter.status(), { owner: 'api:s1', route: 'sdk' });

    const second = arbiter.acquire(apiTalkOwner('s2'), 'sdk');
    assert.deepEqual(second, { ok: false, currentOwner: 'api:s1' });

    assert.equal(arbiter.release(apiTalkOwner('s2')), false);
    assert.equal(arbiter.release(apiTalkOwner('s1')), true);
    assert.deepEqual(arbiter.status(), { owner: 'none', route: 'none' });
    assert.deepEqual(arbiter.acquire(apiTalkOwner('s2'), 'sip'), { ok: true });
    assert.equal(changes.length, 3);
});

test('HomeKit preempts API talk and API can never preempt HomeKit', () => {
    const preempted: string[] = [];
    const reasons: Array<string | undefined> = [];
    const arbiter = new TalkArbiter({
        idleMs: 0,
        onPreempted: (id) => preempted.push(id),
        onChange: (_s, r) => reasons.push(r),
    });

    assert.deepEqual(arbiter.acquire(apiTalkOwner('s1'), 'sdk'), { ok: true });
    const hk = arbiter.acquire('homekit', 'sip');
    assert.deepEqual(hk, { ok: true, preemptedSessionId: 's1' });
    assert.deepEqual(preempted, ['s1']);
    assert.equal(reasons.at(-1), 'preempted by HomeKit');

    assert.deepEqual(arbiter.acquire(apiTalkOwner('s2'), 'sip'), { ok: false, currentOwner: 'homekit' });
    assert.equal(arbiter.release('homekit'), true);
    assert.deepEqual(arbiter.acquire(apiTalkOwner('s2'), 'sip'), { ok: true });
});

test('setRoute transitions sdk -> sip for active owner; idle timer expires API lease unless touched', () => {
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const expired: string[] = [];
    const arbiter = new TalkArbiter({
        idleMs: 10_000,
        timers: {
            setTimeout: (fn, ms) => {
                const entry = { fn, ms, cleared: false };
                scheduled.push(entry);
                return entry as unknown as ReturnType<typeof setTimeout>;
            },
            clearTimeout: (handle) => {
                (handle as unknown as { cleared: boolean }).cleared = true;
            },
        },
        onExpired: (id) => expired.push(id),
    });

    assert.deepEqual(arbiter.acquire(apiTalkOwner('s1'), 'sdk'), { ok: true });
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 10_000);

    assert.equal(arbiter.setRoute(apiTalkOwner('s1'), 'sip'), true);
    assert.deepEqual(arbiter.status(), { owner: 'api:s1', route: 'sip' });

    arbiter.touch(apiTalkOwner('s1'));
    assert.equal(scheduled[0].cleared, true);
    assert.equal(scheduled.length, 2);

    // Fire the latest timer
    scheduled[1].fn();
    assert.deepEqual(expired, ['s1']);
    assert.deepEqual(arbiter.status(), { owner: 'none', route: 'none' });
});
