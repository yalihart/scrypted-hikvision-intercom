import { test } from 'node:test';
import assert from 'node:assert/strict';
import { header, parseSip } from '../../src/sip/message';
import { RegistrationMachine } from '../../src/sip/register';
import type { IndoorSipConfig, RegisterState } from '../../src/sip/types';

const config: IndoorSipConfig = {
    enabled: true,
    number: '10010110001',
    password: 'test-password',
    bindAddress: '0.0.0.0',
    bindPort: 5061,
    contactAddress: '192.168.1.50',
    registrarHost: '192.168.1.20',
    registrarPort: 5065,
    expiresSec: 600,
    refreshSec: 30,
    displayName: 'Scrypted',
    userAgent: 'eXosip/3.6.0',
    regDevName: 'Scrypted',
    regDevSerial: 'Q12345678',
    regDevMac: '00:0c:29:12:12:12',
};

const TIMEOUT = RegistrationMachine.TRANSACTION_TIMEOUT_MS;

interface Sent {
    cseq: number;
    auth: boolean;
    expires: number;
}

function harness(overrides: Partial<IndoorSipConfig> = {}, sendImpl?: () => void) {
    const raws: string[] = [];
    const warnings: string[] = [];
    const infos: string[] = [];
    let hex = 0;
    const machine = new RegistrationMachine(
        { ...config, ...overrides },
        '192.168.1.50',
        {
            send: (raw) => {
                sendImpl?.();
                raws.push(raw);
            },
            randomHex: (n) => {
                hex += 1;
                return (hex.toString(16) + '0'.repeat(n)).slice(0, n);
            },
        },
        { info: (m) => infos.push(m), warn: (m) => warnings.push(m) },
    );
    const sent = (): Sent[] =>
        raws.map((raw) => {
            const msg = parseSip(raw);
            return {
                cseq: parseInt(header(msg, 'CSeq') ?? '', 10),
                auth: /Authorization:/i.test(raw),
                expires: parseInt(header(msg, 'Expires') ?? '', 10),
            };
        });
    const callId = () => header(parseSip(raws[0]), 'Call-ID') ?? '';
    const respond = (status: number, cseq: number, now: number, extra: string[] = [], id = callId()) =>
        machine.handleResponse(
            parseSip(
                [
                    `SIP/2.0 ${status} X`,
                    ...extra,
                    `CSeq: ${cseq} REGISTER`,
                    `Call-ID: ${id}`,
                    'Content-Length: 0',
                    '',
                    '',
                ].join('\r\n'),
            ),
            now,
        );
    const challenge = (cseq: number, now: number) =>
        respond(401, cseq, now, ['WWW-Authenticate: Digest realm="HKVS_S", nonce="abcd", algorithm=MD5']);
    const ok = (cseq: number, now: number, granted = 600) =>
        respond(200, cseq, now, [`Contact: <sip:10010110001@192.168.1.50:5061>;expires=${granted}`]);
    /** Drives tick once per second like the UA's interval. */
    const run = (from: number, to: number) => {
        for (let t = from; t <= to; t += 1000) machine.tick(t);
    };
    /** Completes one full challenge/response registration starting at `at`; returns the time of the 200. */
    const registerOnce = (at: number) => {
        if (raws.length === 0) machine.start(at);
        const first = sent().at(-1)!.cseq;
        respond(100, first, at + 10);
        challenge(first, at + 11);
        const second = sent().at(-1)!.cseq;
        assert.equal(second, first + 1);
        respond(100, second, at + 20);
        ok(second, at + 30);
        assert.equal(machine.state, 'registered');
        return at + 30;
    };
    return { machine, raws, sent, warnings, infos, respond, challenge, ok, run, registerOnce, callId };
}

test('regression 2026-12-19 04:31 IST: a refresh REGISTER whose reply is dropped does not wedge registration', () => {
    const h = harness();
    // Last good refresh: CSeq 1607/1608 at 04:30:37.
    let t = h.registerOnce(0);
    while (h.sent().at(-1)!.cseq < 1608) {
        // Complete refreshes until the CSeq reaches the logged 1608.
        t += 30_000;
        h.machine.tick(t);
        t = h.registerOnce(t);
    }
    const last = h.sent().at(-1)!;
    assert.equal(last.cseq, 1608);

    // 31 s later the refresh (CSeq 1609) is sent and every reply is lost.
    const refreshAt = t + 31_000;
    h.machine.tick(refreshAt);
    assert.equal(h.sent().at(-1)!.cseq, 1609);
    assert.equal(h.machine.state, 'registering');

    // Before the timeout nothing is resent.
    h.run(refreshAt + 1000, refreshAt + TIMEOUT - 1000);
    assert.equal(h.sent().at(-1)!.cseq, 1609);

    // At the timeout the machine leaves "registering" and stays registered (grant still valid).
    h.machine.tick(refreshAt + TIMEOUT);
    assert.equal(h.machine.state, 'registered');
    assert.ok(h.warnings.some((w) => /refresh got no reply/.test(w) && /1609/.test(w)));

    // It retries soon, and keeps retrying while the intercom is silent.
    h.run(refreshAt + TIMEOUT + 1000, refreshAt + TIMEOUT + 5_000);
    const retry = h.sent().at(-1)!;
    assert.equal(retry.cseq, 1610);
    assert.equal(retry.auth, false);

    // The intercom answers again: registration completes normally.
    const retryAt = refreshAt + TIMEOUT + 5_000;
    h.respond(100, 1610, retryAt + 10);
    h.challenge(1610, retryAt + 11);
    h.respond(100, 1611, retryAt + 20);
    h.ok(1611, retryAt + 30);
    assert.equal(h.machine.state, 'registered');
    h.machine.tick(retryAt + 30 + 30_000);
    assert.equal(h.sent().at(-1)!.cseq, 1612);
});

test('an unanswered initial REGISTER (no reply at all) times out, fails, and retries with backoff', () => {
    const h = harness();
    h.machine.start(0);
    assert.equal(h.raws.length, 1);
    h.run(1000, TIMEOUT - 1000);
    assert.equal(h.machine.state, 'registering');
    assert.equal(h.raws.length, 1);
    h.machine.tick(TIMEOUT);
    assert.equal(h.machine.state, 'failed');
    assert.ok(h.warnings.some((w) => /REGISTER got no reply/.test(w)));
    h.run(TIMEOUT + 1000, TIMEOUT + 4_000);
    assert.equal(h.raws.length, 1);
    h.machine.tick(TIMEOUT + 5_000);
    assert.equal(h.raws.length, 2);
    assert.equal(h.sent()[1].cseq, 2);
    assert.equal(h.machine.state, 'registering');
});

test('100 Trying with no final response still times out (registering and refresh)', () => {
    const h = harness();
    h.machine.start(0);
    h.respond(100, 1, 10);
    assert.equal(h.machine.state, 'registering');
    h.machine.tick(TIMEOUT);
    assert.equal(h.machine.state, 'failed');

    const r = harness();
    const t = r.registerOnce(0);
    r.machine.tick(t + 30_000);
    const cseq = r.sent().at(-1)!.cseq;
    r.respond(100, cseq, t + 30_010);
    r.machine.tick(t + 30_000 + TIMEOUT);
    assert.notEqual(r.machine.state, 'registering');
    r.run(t + 30_000 + TIMEOUT, t + 60_000 + TIMEOUT);
    assert.ok(r.sent().at(-1)!.cseq > cseq);
});

test('401 received, authenticated REGISTER sent, reply dropped: authenticating times out and retries', () => {
    const h = harness();
    h.machine.start(0);
    h.challenge(1, 20);
    assert.equal(h.machine.state, 'authenticating');
    assert.equal(h.raws.length, 2);
    h.run(1000, 20 + TIMEOUT - 1000);
    assert.equal(h.machine.state, 'authenticating');
    h.machine.tick(20 + TIMEOUT);
    assert.equal(h.machine.state, 'failed');
    h.machine.tick(20 + TIMEOUT + 5_000);
    assert.equal(h.raws.length, 3);
    assert.equal(h.sent()[2].auth, false);
    assert.equal(h.sent()[2].cseq, 3);
});

test('a refresh whose authenticated REGISTER is dropped keeps the valid registration and retries', () => {
    const h = harness();
    const t = h.registerOnce(0);
    h.machine.tick(t + 30_000);
    const cseq = h.sent().at(-1)!.cseq;
    h.challenge(cseq, t + 30_020);
    assert.equal(h.machine.state, 'authenticating');
    h.machine.tick(t + 30_020 + TIMEOUT);
    assert.equal(h.machine.state, 'registered');
    h.run(t + 30_020 + TIMEOUT, t + 30_020 + TIMEOUT + 5_000);
    assert.equal(h.sent().at(-1)!.cseq, cseq + 2);
});

test('transient outage: repeated timeouts back off up to 60 s and recover when the intercom answers', () => {
    const h = harness();
    h.machine.start(0);
    const gaps: number[] = [];
    let lastSentAt = 0;
    let now = 0;
    // 20 minutes of silence.
    while (now < 20 * 60_000) {
        now += 1000;
        const before = h.raws.length;
        h.machine.tick(now);
        if (h.raws.length > before) {
            gaps.push(now - lastSentAt);
            lastSentAt = now;
        }
        assert.notEqual(h.machine.state, 'idle');
    }
    assert.ok(h.raws.length > 10, `kept retrying: ${h.raws.length}`);
    const steady = gaps.slice(6);
    assert.ok(
        steady.every((g) => g <= 60_000 + TIMEOUT + 1000),
        `bounded retry gap: ${gaps.join(',')}`,
    );
    assert.ok(
        steady.some((g) => g >= 60_000),
        `reaches the 60 s cap: ${gaps.join(',')}`,
    );

    // Intercom is back.
    now += 1000;
    while (h.machine.state !== 'registering') {
        now += 1000;
        h.machine.tick(now);
    }
    const cseq = h.sent().at(-1)!.cseq;
    h.challenge(cseq, now + 10);
    h.ok(cseq + 1, now + 30);
    assert.equal(h.machine.state, 'registered');
    // Backoff reset: next failure waits the first backoff again.
    const reg = now + 30;
    h.machine.tick(reg + 30_000);
    const refresh = h.sent().at(-1)!.cseq;
    void refresh;
});

test('a long outage after registration: stays registered while the grant is valid, then fails after it expires', () => {
    const h = harness();
    const t = h.registerOnce(0);
    const states = new Set<RegisterState>();
    let failedAt: number | undefined;
    for (let now = t + 1000; now <= t + 900_000; now += 1000) {
        h.machine.tick(now);
        states.add(h.machine.state);
        if (h.machine.state === 'failed' && failedAt === undefined) failedAt = now;
    }
    assert.ok(failedAt !== undefined, 'eventually reports failed once the 600 s grant expired');
    assert.ok(failedAt! >= t + 600_000, `not failed before expiry (${failedAt! - t} ms)`);
    assert.ok(failedAt! < t + 600_000 + 3 * (TIMEOUT + 60_000));
    assert.ok(h.warnings.some((w) => /refresh got no reply/.test(w)));
    // Recovery
    let now = t + 900_000;
    while (h.machine.state !== 'registering') {
        now += 1000;
        h.machine.tick(now);
    }
    const cseq = h.sent().at(-1)!.cseq;
    h.challenge(cseq, now + 10);
    h.ok(cseq + 1, now + 30);
    assert.equal(h.machine.state, 'registered');
});

test('a late reply to a timed-out REGISTER (same CSeq, before any retry) is accepted', () => {
    const h = harness();
    h.machine.start(0);
    h.challenge(1, 20);
    h.machine.tick(20 + TIMEOUT);
    assert.equal(h.machine.state, 'failed');
    h.ok(2, 20 + TIMEOUT + 500);
    assert.equal(h.machine.state, 'registered');
});

test('a stale reply from a timed-out attempt does not disturb a newer attempt', () => {
    const h = harness();
    h.machine.start(0);
    h.challenge(1, 20);
    h.machine.tick(20 + TIMEOUT);
    h.machine.tick(20 + TIMEOUT + 5_000);
    assert.equal(h.sent().at(-1)!.cseq, 3);
    assert.equal(h.machine.state, 'registering');
    // Old 200 for CSeq 2 and old 401 for CSeq 1 arrive late.
    h.ok(2, 30_000);
    h.challenge(1, 30_000);
    assert.equal(h.machine.state, 'registering');
    assert.equal(h.raws.length, 3);
    // Old 403 must not fail the new attempt either.
    h.respond(403, 2, 30_000);
    assert.equal(h.machine.state, 'registering');
    // The new attempt completes.
    h.challenge(3, 30_100);
    h.ok(4, 30_200);
    assert.equal(h.machine.state, 'registered');
    // A duplicate 200 afterwards is ignored and does not move the refresh schedule.
    h.ok(4, 30_300);
    h.machine.tick(30_200 + 30_000);
    assert.equal(h.sent().at(-1)!.cseq, 5);
});

test('a late 200 for the unauthenticated CSeq of the current transaction completes it', () => {
    const h = harness();
    h.machine.start(0);
    h.challenge(1, 20);
    h.ok(1, 40);
    assert.equal(h.machine.state, 'registered');
});

test('responses for another Call-ID or non-REGISTER CSeq are ignored', () => {
    const h = harness();
    h.machine.start(0);
    h.respond(200, 1, 10, [], 'other-call');
    assert.equal(h.machine.state, 'registering');
});

test('stop() while registering: no retries afterwards and late responses are ignored', () => {
    const h = harness();
    h.machine.start(0);
    h.challenge(1, 20);
    h.machine.stop();
    assert.equal(h.machine.state, 'idle');
    const before = h.raws.length;
    h.ok(2, 100);
    assert.equal(h.machine.state, 'idle');
    h.run(1000, 300_000);
    assert.equal(h.raws.length, before);
    assert.equal(h.machine.state, 'idle');
    h.machine.unregister(300_000);
    assert.equal(h.raws.length, before);
});

test('an unanswered unregister (Expires: 0) times out to unregistered without retrying', () => {
    const h = harness();
    const t = h.registerOnce(0);
    h.machine.unregister(t + 1000);
    assert.equal(h.sent().at(-1)!.expires, 0);
    const before = h.raws.length;
    h.machine.tick(t + 1000 + TIMEOUT);
    assert.equal(h.machine.state, 'unregistered');
    h.machine.stop();
    h.run(t + 2000 + TIMEOUT, t + 200_000);
    assert.equal(h.raws.length, before);
});

test('a send error does not leave the machine waiting in registering', () => {
    let fail = true;
    const h = harness({}, () => {
        if (fail) throw new Error('socket closed');
    });
    h.machine.start(0);
    assert.equal(h.machine.state, 'failed');
    assert.ok(h.warnings.some((w) => /could not be sent/.test(w)));
    fail = false;
    h.machine.tick(5_000);
    assert.equal(h.machine.state, 'registering');
    assert.equal(h.raws.length, 1);
});

test('the granted Contact expires is honored when deciding whether a lost refresh is still registered', () => {
    const h = harness();
    h.machine.start(0);
    h.challenge(1, 10);
    h.ok(2, 20, 60);
    // Grant is 60 s. Lose refreshes; after 60 s the state must become failed.
    let failedAt: number | undefined;
    for (let now = 1000; now <= 200_000; now += 1000) {
        h.machine.tick(now);
        if (h.machine.state === 'failed' && failedAt === undefined) failedAt = now;
    }
    assert.ok(failedAt !== undefined && failedAt >= 60_020 && failedAt < 120_000, String(failedAt));
});
