import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    defaultHangupOptions,
    parseHangupOrder,
    runHangup,
    type HangupIO,
    type HangupOptions,
} from '../src/call-hangup';
import type { CallState } from '../src/isapi-tunnel';

function delay() {
    return Promise.resolve();
}

function io(
    overrides: Partial<HangupIO> & { state?: CallState } = {},
): HangupIO & { cleared: number; steps: string[] } {
    let state: CallState = overrides.state ?? 'onCall';
    const cleared = { n: 0 };
    const steps: string[] = [];
    const base: HangupIO = {
        callState: () => (state === 'idle' ? 'idle' : 'onCall'),
        sipAvailable: () => true,
        sipTerminate: async () => ({ sent: 'bye', response: true }),
        sipRetransmit: async () => ({ response: false, detail: 'not used' }),
        isapiAvailable: () => true,
        isapiHangup: async () => ({ ok: false, detail: 'not used' }),
        sdkAvailable: () => true,
        sdkHangup: async () => ({ ok: false, detail: 'not used' }),
        getCallStatus: async () => state,
        rtpQuiet: () => true,
        incomingTerminated: () => false,
        clearLocal: async () => {
            cleared.n += 1;
            state = 'idle';
        },
        now: () => '2026-11-24T16:00:00.000Z',
        sleep: delay,
        onStep: (step) => steps.push(`${step.method}:${step.outcome}`),
        ...overrides,
        // keep state helper working if getCallStatus not overridden after spread
    };
    // Re-bind getCallStatus/clearLocal if the caller didn't override them, so they close over `state`.
    if (!overrides.getCallStatus) base.getCallStatus = async () => state;
    if (!overrides.clearLocal) {
        base.clearLocal = async () => {
            cleared.n += 1;
            state = 'idle';
        };
    }
    if (!overrides.callState) base.callState = () => (state === 'idle' ? 'idle' : 'onCall');
    const wrapped = base as HangupIO & { cleared: number; steps: string[]; setState: (s: CallState) => void };
    Object.defineProperty(wrapped, 'cleared', { get: () => cleared.n });
    Object.defineProperty(wrapped, 'steps', { get: () => steps });
    wrapped.setState = (s) => {
        state = s;
    };
    return wrapped;
}

const fast: HangupOptions = { ...defaultHangupOptions(), verifyTimeoutMs: 1, verifyPollMs: 1, sipTimeoutMs: 1 };

test('parseHangupOrder keeps known methods and falls back to the default', () => {
    assert.deepEqual(parseHangupOrder('sdk, sip,isapi'), ['sdk', 'sip', 'isapi']);
    assert.deepEqual(parseHangupOrder('nope, sip-retransmit'), ['sip-retransmit']);
    assert.deepEqual(parseHangupOrder(''), ['sip', 'isapi', 'sdk', 'sip-retransmit']);
    assert.deepEqual(parseHangupOrder('SIP,ISAPI'), ['sip', 'isapi']);
});

test('SIP 200 plus idle callStatus ends the chain and skips later methods', async () => {
    const h = io({
        sipTerminate: async () => ({ sent: 'bye', response: true }),
        getCallStatus: async () => 'idle',
        isapiHangup: async () => {
            throw new Error('ISAPI should not run');
        },
        sdkHangup: async () => {
            throw new Error('SDK should not run');
        },
    });
    const result = await runHangup(h, fast);
    assert.equal(result.method, 'sip');
    assert.equal(result.verified, true);
    assert.equal(result.state, 'idle');
    assert.equal(h.cleared, 1);
    assert.ok(result.steps.some((s) => s.method === 'sip' && s.outcome === 'accepted'));
    assert.ok(result.steps.some((s) => s.method === 'verify' && s.outcome === 'verified'));
    assert.ok(!result.steps.some((s) => s.method === 'isapi' || s.method === 'sdk'));
});

test('603 Decline before answer is verified when the doorbell also hangs up', async () => {
    let remote = false;
    const h = io({
        state: 'ring',
        callState: () => 'ring',
        sipTerminate: async () => {
            remote = true;
            return { sent: 'reject', response: true, detail: '603 Decline sent' };
        },
        incomingTerminated: () => remote,
        getCallStatus: async () => (remote ? 'idle' : 'ring'),
    });
    const result = await runHangup(h, fast);
    assert.equal(result.method, 'sip');
    assert.equal(result.verified, true);
    assert.match(result.steps.find((s) => s.method === 'sip')?.detail ?? '', /603 Decline|reject/);
});

test('escalates to ISAPI when SIP gets no 200 and the call stays up', async () => {
    let status: CallState = 'onCall';
    const cmds: string[] = [];
    const h = io({
        sipTerminate: async () => ({ sent: 'bye', response: false, detail: 'no 200' }),
        isapiHangup: async (cmd) => {
            cmds.push(cmd);
            if (cmd === 'hangUp') {
                status = 'idle';
                return { ok: true };
            }
            return { ok: false, detail: 'no' };
        },
        getCallStatus: async () => status,
        sdkHangup: async () => {
            throw new Error('SDK should not run');
        },
    });
    const result = await runHangup(h, fast);
    assert.equal(result.method, 'isapi');
    assert.equal(result.verified, true);
    assert.deepEqual(cmds, ['hangUp']);
    assert.ok(result.steps.some((s) => s.method === 'sip' && s.outcome === 'timeout'));
});

test('escalates to SDK after ISAPI fails, then verifies via callStatus', async () => {
    let status: CallState = 'onCall';
    const h = io({
        sipTerminate: async () => ({ sent: 'bye', response: false }),
        isapiHangup: async () => ({ ok: false, detail: '401' }),
        sdkHangup: async (cmd) => {
            if (cmd === 'hangUp') {
                status = 'idle';
                return { ok: true };
            }
            return { ok: false, detail: 'no' };
        },
        getCallStatus: async () => status,
    });
    const result = await runHangup(h, fast);
    assert.equal(result.method, 'sdk');
    assert.equal(result.verified, true);
});

test('retransmits BYE when earlier methods do not end the call', async () => {
    let status: CallState = 'onCall';
    let retried = 0;
    const h = io({
        sipTerminate: async () => ({ sent: 'bye', response: false }),
        isapiHangup: async () => ({ ok: false, detail: 'fail' }),
        sdkHangup: async () => ({ ok: false, detail: 'fail' }),
        sipRetransmit: async () => {
            retried += 1;
            status = 'idle';
            return { response: true };
        },
        getCallStatus: async () => status,
    });
    const result = await runHangup(h, fast);
    assert.equal(result.method, 'sip-retransmit');
    assert.equal(result.verified, true);
    assert.equal(retried, 1);
});

test('clears local state even when nothing verifies', async () => {
    const h = io({
        sipTerminate: async () => ({ sent: 'bye', response: false }),
        isapiHangup: async () => ({ ok: false, detail: 'fail' }),
        sdkHangup: async () => ({ ok: false, detail: 'fail' }),
        sipRetransmit: async () => ({ response: false }),
        getCallStatus: async () => 'onCall',
        incomingTerminated: () => false,
        rtpQuiet: () => false,
    });
    const result = await runHangup(h, fast);
    assert.equal(result.method, 'local-clear');
    assert.equal(result.verified, false);
    assert.equal(result.state, 'idle');
    assert.equal(h.cleared, 1);
    assert.ok(result.steps.some((s) => s.method === 'local-clear'));
});

test('a custom order can try SDK first, and skipped methods are recorded', async () => {
    let status: CallState = 'onCall';
    const h = io({
        sipAvailable: () => false,
        isapiAvailable: () => false,
        sdkHangup: async () => {
            status = 'idle';
            return { ok: true };
        },
        getCallStatus: async () => status,
    });
    const result = await runHangup(h, { ...fast, order: ['sip', 'isapi', 'sdk'] });
    assert.equal(result.method, 'sdk');
    assert.ok(result.steps.some((s) => s.method === 'sip' && s.outcome === 'skipped'));
    assert.ok(result.steps.some((s) => s.method === 'isapi' && s.outcome === 'skipped'));
});

test('retries a method before moving on when attempts is 2', async () => {
    let tries = 0;
    let status: CallState = 'onCall';
    const h = io({
        sipTerminate: async () => {
            tries += 1;
            if (tries < 2) return { sent: 'bye' as const, response: false, detail: 'first miss' };
            status = 'idle';
            return { sent: 'bye' as const, response: true };
        },
        isapiHangup: async () => {
            throw new Error('should not reach ISAPI');
        },
        getCallStatus: async () => status,
    });
    const result = await runHangup(h, { ...fast, attempts: 2 });
    assert.equal(tries, 2);
    assert.equal(result.method, 'sip');
    assert.equal(result.verified, true);
});

test('onStep receives every attempt so SSE can show the chain', async () => {
    const seen: string[] = [];
    const h = io({
        sipTerminate: async () => ({ sent: 'bye', response: true }),
        getCallStatus: async () => 'idle',
        onStep: (step) => seen.push(`${step.method}:${step.outcome}`),
    });
    await runHangup(h, fast);
    assert.deepEqual(seen, ['sip:accepted', 'verify:verified', 'local-clear:accepted']);
});

test('parseHangupOrder drops duplicate methods, keeping the first of each', () => {
    assert.deepEqual(parseHangupOrder(Array(50).fill('sip').join(',')), ['sip']);
    assert.deepEqual(parseHangupOrder('sip, isapi, sip, sdk, isapi'), ['sip', 'isapi', 'sdk']);
});

test('unknown callStatus plus quiet RTP is not verified', async () => {
    const h = io({
        sipTerminate: async () => ({ sent: 'bye', response: true, detail: 'bye 200 OK' }),
        getCallStatus: async () => 'unknown',
        rtpQuiet: () => true,
        incomingTerminated: () => false,
    });
    const result = await runHangup(h, { ...fast, order: ['sip'] });
    assert.equal(result.verified, false);
    assert.equal(result.method, 'local-clear');
    assert.ok(result.steps.some((s) => s.method === 'verify' && s.detail === 'callStatus=unknown'));
});

test('an unanswered ring with unknown callStatus is not verified', async () => {
    const h = io({
        state: 'ring',
        callState: () => 'ring',
        sipTerminate: async () => ({ sent: 'reject', response: true, detail: '603 Decline sent' }),
        getCallStatus: async () => 'unknown',
        rtpQuiet: () => true,
        incomingTerminated: () => false,
    });
    const result = await runHangup(h, fast);
    assert.equal(result.verified, false);
});

test('a stale incomingTerminated flag is cleared at the start of hang-up', async () => {
    let remote = true;
    const h = io({
        sipAvailable: () => false,
        isapiAvailable: () => true,
        isapiHangup: async () => ({ ok: true }),
        incomingTerminated: () => remote,
        resetIncomingTerminated: () => {
            remote = false;
        },
        getCallStatus: async () => 'onCall',
        rtpQuiet: () => true,
    });
    const result = await runHangup(h, fast);
    assert.equal(remote, false);
    assert.equal(result.verified, false);
    assert.ok(result.steps.some((s) => s.method === 'isapi' && s.outcome === 'accepted'));
    assert.ok(result.steps.some((s) => s.method === 'verify' && s.outcome === 'unverified'));
});

test('the hang-up deadline skips remaining methods', async () => {
    const h = io({
        sipAvailable: () => true,
        sipTerminate: async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
            return { sent: 'bye' as const, response: false, detail: 'no 200' };
        },
        isapiAvailable: () => true,
        isapiHangup: async () => ({ ok: false, detail: 'failed' }),
        sdkAvailable: () => true,
        sdkHangup: async () => ({ ok: false, detail: 'failed' }),
        getCallStatus: async () => 'onCall',
        incomingTerminated: () => false,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    const result = await runHangup(h, { ...fast, deadlineMs: 10, verifyTimeoutMs: 1 });
    assert.equal(result.verified, false);
    assert.ok(
        result.steps.some((s) => s.outcome === 'skipped' && (s.detail ?? '').includes('deadline')),
        result.steps.map((s) => `${s.method}:${s.outcome}:${s.detail}`).join(', '),
    );
});

test('a hanging getCallStatus does not hang hang-up', async () => {
    const h = io({
        sipTerminate: async () => ({ sent: 'bye', response: true, detail: 'bye 200 OK' }),
        isapiAvailable: () => false,
        sdkAvailable: () => false,
        getCallStatus: () => new Promise(() => undefined),
        incomingTerminated: () => false,
    });
    const started = Date.now();
    const result = await runHangup(h, {
        ...fast,
        order: ['sip'],
        callTimeoutMs: 20,
        verifyTimeoutMs: 30,
        deadlineMs: 80,
    });
    assert.ok(Date.now() - started < 1000, 'hang-up should not wait on a stuck callStatus');
    assert.equal(result.verified, false);
    assert.ok(result.steps.some((s) => (s.detail ?? '').includes('callStatus=unknown')));
});

test('ISAPI is skipped when the transport is unavailable', async () => {
    const h = io({
        sipAvailable: () => false,
        isapiAvailable: () => false,
        sdkAvailable: () => false,
        getCallStatus: async () => 'onCall',
        incomingTerminated: () => false,
    });
    const result = await runHangup(h, { ...fast, order: ['isapi'] });
    const skipped = result.steps.find((s) => s.method === 'isapi');
    assert.equal(skipped?.outcome, 'skipped');
    assert.equal(skipped?.detail, 'ISAPI transport is unavailable');
});
