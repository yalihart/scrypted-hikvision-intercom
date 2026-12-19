import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CALL_SIGNAL_CODES,
    CallControl,
    describeCallSignal,
    releaseCall,
    releasePlan,
    type CallSignalCmd,
} from '../src/call-control';
import type { CallState } from '../src/isapi-tunnel';
import { fail, ok, sdkError, type Result } from '../src/sdk/errors';
import { recordingConsole } from './helpers/fakes';

/** Simulated station: `effects` says what each command does to the call state. */
function station(initial: CallState, effects: Partial<Record<CallSignalCmd, (s: CallState) => CallState>>) {
    let state = initial;
    const sent: CallSignalCmd[] = [];
    const io = {
        getCallStatus: async () => state,
        sendCallSignal: async (cmd: CallSignalCmd): Promise<Result<void>> => {
            sent.push(cmd);
            const effect = effects[cmd];
            if (!effect) return fail(sdkError('NET_DVR_SetDVRConfig', 29));
            state = effect(state);
            return ok(undefined);
        },
        sleep: async () => {},
        console: recordingConsole(),
    };
    return { io, sent };
}

test('the SDK command codes match NET_DVR_VIDEO_CALL_PARAM', () => {
    assert.deepEqual(CALL_SIGNAL_CODES, { answer: 2, hangUp: 5, reject: 3, cancel: 1 });
});

test('a ringing call is released with answer then hangUp', async () => {
    const st = station('ring', { answer: () => 'onCall', hangUp: (s) => (s === 'onCall' ? 'idle' : s) });
    const result = await releaseCall(st.io, 'talk ended', { settleMs: 0 });
    assert.deepEqual(st.sent, ['answer', 'hangUp']);
    assert.equal(result.released, true);
});

test('if answer is refused while ringing, reject is the fallback', async () => {
    const st = station('ring', { hangUp: (s) => s, reject: () => 'idle' });
    const result = await releaseCall(st.io, 'door opened', { settleMs: 0 });
    assert.deepEqual(st.sent, ['answer', 'hangUp', 'reject']);
    assert.equal(result.final, 'idle');
});

test('an idle station gets no commands', async () => {
    const st = station('idle', {});
    const result = await releaseCall(st.io, 'x', { settleMs: 0 });
    assert.deepEqual(st.sent, []);
    assert.equal(result.released, true);
});

test('an unreadable status still sends hangUp', () => {
    assert.deepEqual(releasePlan('unknown'), [['hangUp']]);
    assert.deepEqual(releasePlan('onCall'), [['hangUp'], ['answer', 'hangUp']]);
});

test('a station that never goes idle is reported, not looped on', async () => {
    const st = station('onCall', { hangUp: (s) => s, answer: (s) => s });
    const result = await releaseCall(st.io, 'x', { settleMs: 0 });
    assert.equal(result.released, false);
    assert.deepEqual(st.sent, ['hangUp', 'answer', 'hangUp']);
});

test('a refused call signal is described with the Hik-Connect hint', () => {
    assert.match(describeCallSignal('cancel', fail(sdkError('NET_DVR_SetDVRConfig', 29))), /Hik-Connect/);
    assert.equal(describeCallSignal('answer', ok(undefined)), 'callSignal answer: accepted');
});

test('CallControl.signal logs failures as warnings', async () => {
    const st = station('ring', {});
    const calls = new CallControl(st.io);
    const result = await calls.signal('cancel');
    assert.equal(result.ok, false);
    assert.ok(st.io.console.lines.some((line) => line.startsWith('warn callSignal cancel')));
});
