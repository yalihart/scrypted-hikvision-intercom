/**
 * Answer, hang up, cancel or reject the station's current call over the SDK
 * (NET_DVR_SetDVRConfig with NET_DVR_SET_CALL_SIGNAL), plus "release by state".
 *
 * Release by state (carried over from the fork's call-release.ts): ending a call
 * depends on its state, and a successful reply does not prove the call ended, so
 * the call status is re-read until it reports idle.
 *  - ring:   answer, then hangUp ("reject" as a fallback)
 *  - onCall: hangUp
 *  - idle:   nothing to do
 *
 * Note (pergolafabio #366): some stations answer call signals with error 29 unless
 * they are connected to Hik-Connect.
 */

import { CallSignal, type CallSignalValue } from './sdk/constants';
import { describeError, type Result } from './sdk/errors';
import type { CallState } from './isapi-tunnel';

export type CallSignalCmd = 'answer' | 'hangUp' | 'reject' | 'cancel';

/** NET_DVR_VIDEO_CALL_PARAM.dwCmdType for each command. */
export const CALL_SIGNAL_CODES: Record<CallSignalCmd, CallSignalValue> = {
    answer: CallSignal.Answer,
    hangUp: CallSignal.End,
    reject: CallSignal.Refuse,
    cancel: CallSignal.Cancel,
};

/** Device I/O the call logic needs (injected so it can be tested without the SDK). */
export interface CallControlIO {
    getCallStatus(): Promise<CallState>;
    sendCallSignal(cmd: CallSignalCmd): Promise<Result<void>>;
    sleep(ms: number): Promise<void>;
    console: Pick<Console, 'info' | 'warn' | 'debug'>;
}

export interface CallReleaseOptions {
    /** How long to wait for the station to report idle after each step. */
    settleMs?: number;
    pollMs?: number;
}

export interface CallReleaseResult {
    initial: CallState;
    final: CallState;
    released: boolean;
    sent: CallSignalCmd[];
}

/** One console line for a call-signal result. */
export function describeCallSignal(cmd: CallSignalCmd, result: Result<void>): string {
    return result.ok ? `callSignal ${cmd}: accepted` : `callSignal ${cmd}: ${describeError(result.error)}`;
}

/** The commands to try, in order, for a call in the given state. */
export function releasePlan(state: CallState): CallSignalCmd[][] {
    if (state === 'ring') return [['answer', 'hangUp'], ['reject']];
    if (state === 'onCall') return [['hangUp'], ['answer', 'hangUp']];
    // The status read failed: still send hangUp rather than assume idle.
    if (state === 'unknown') return [['hangUp']];
    return [];
}

async function waitForIdle(io: CallControlIO, settleMs: number, pollMs: number): Promise<CallState> {
    let state = await io.getCallStatus();
    for (let waited = 0; state !== 'idle' && waited < settleMs; waited += pollMs) {
        await io.sleep(pollMs);
        state = await io.getCallStatus();
    }
    return state;
}

/** Releases whatever call the station is in and confirms it reached idle. */
export async function releaseCall(
    io: CallControlIO,
    reason: string,
    options: CallReleaseOptions = {},
): Promise<CallReleaseResult> {
    const settleMs = options.settleMs ?? 2000;
    const pollMs = options.pollMs ?? 200;
    const initial = await io.getCallStatus();
    const sent: CallSignalCmd[] = [];

    if (initial === 'idle') {
        io.console.debug(`Release call (${reason}): station already idle`);
        return { initial, final: initial, released: true, sent };
    }
    if (initial === 'unknown') {
        io.console.warn(`Release call (${reason}): could not read the call status; sending hangUp anyway`);
    } else {
        io.console.info(`Release call (${reason}): station is ${initial}`);
    }

    let state: CallState = initial;
    for (const step of releasePlan(initial)) {
        for (const cmd of step) {
            const result = await io.sendCallSignal(cmd);
            sent.push(cmd);
            io.console.info(describeCallSignal(cmd, result));
        }
        state = await waitForIdle(io, settleMs, pollMs);
        if (state === 'idle') break;
        io.console.warn(`Release call (${reason}): station still ${state} after ${step.join(' + ')}`);
    }

    if (state === 'idle') {
        io.console.info(`Release call (${reason}): station is idle`);
    } else {
        io.console.warn(
            `Release call (${reason}): station did not return to idle (still ${state}); it will time out on its own`,
        );
    }
    return { initial, final: state, released: state === 'idle', sent };
}

/** Call control for one doorbell. */
export class CallControl {
    constructor(private readonly io: CallControlIO) {}

    /** Sends one call signal and logs the outcome. */
    async signal(cmd: CallSignalCmd): Promise<Result<void>> {
        const result = await this.io.sendCallSignal(cmd);
        const line = describeCallSignal(cmd, result);
        if (result.ok) this.io.console.info(line);
        else this.io.console.warn(line);
        return result;
    }

    /** Ends the current call according to its state (see releaseCall). */
    release(reason: string, options?: CallReleaseOptions): Promise<CallReleaseResult> {
        return releaseCall(this.io, reason, options);
    }
}
