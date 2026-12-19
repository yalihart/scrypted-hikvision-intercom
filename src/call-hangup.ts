/**
 * Robust, configurable hang-up: SIP 603 Decline (while ringing) or BYE (after
 * answer), then ISAPI callSignal, then SDK call-control, then a SIP retransmit.
 * Each step is verified (doorbell BYE/CANCEL, or callStatus idle) and recorded
 * so the local API can surface what worked.
 */

import type { CallState } from './isapi-tunnel';

export const HANGUP_METHODS = ['sip', 'isapi', 'sdk', 'sip-retransmit'] as const;
export type HangupMethod = (typeof HANGUP_METHODS)[number];
export type HangupMethodUsed = HangupMethod | 'local-clear';

export const DEFAULT_HANGUP_ORDER: HangupMethod[] = ['sip', 'isapi', 'sdk', 'sip-retransmit'];
export const DEFAULT_HANGUP_SIP_TIMEOUT_MS = 2000;
export const DEFAULT_HANGUP_VERIFY_TIMEOUT_MS = 2000;
export const DEFAULT_HANGUP_VERIFY_POLL_MS = 200;
export const DEFAULT_HANGUP_ATTEMPTS = 1;
export const DEFAULT_HANGUP_DEADLINE_MS = 20_000;
export const DEFAULT_HANGUP_CALL_TIMEOUT_MS = 2_000;

export interface HangupOptions {
    order: HangupMethod[];
    /** How long to wait for a SIP 200 after BYE (or for the 603 to be sent). */
    sipTimeoutMs: number;
    /** How long to wait for the station to show idle (or an incoming BYE/CANCEL). */
    verifyTimeoutMs: number;
    verifyPollMs: number;
    /** Attempts per method before moving to the next one. */
    attempts: number;
    /** Overall budget for the whole chain (milliseconds). */
    deadlineMs: number;
    /** Per-call timeout for callStatus / callSignal-style I/O. */
    callTimeoutMs: number;
}

export function defaultHangupOptions(): HangupOptions {
    return {
        order: [...DEFAULT_HANGUP_ORDER],
        sipTimeoutMs: DEFAULT_HANGUP_SIP_TIMEOUT_MS,
        verifyTimeoutMs: DEFAULT_HANGUP_VERIFY_TIMEOUT_MS,
        verifyPollMs: DEFAULT_HANGUP_VERIFY_POLL_MS,
        attempts: DEFAULT_HANGUP_ATTEMPTS,
        deadlineMs: DEFAULT_HANGUP_DEADLINE_MS,
        callTimeoutMs: DEFAULT_HANGUP_CALL_TIMEOUT_MS,
    };
}

export function parseHangupOrder(raw: string | null | undefined): HangupMethod[] {
    const parts = (raw ?? '')
        .split(/[,\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    const order: HangupMethod[] = [];
    const seen = new Set<HangupMethod>();
    for (const part of parts) {
        if (!(HANGUP_METHODS as readonly string[]).includes(part)) continue;
        const method = part as HangupMethod;
        if (seen.has(method)) continue;
        seen.add(method);
        order.push(method);
    }
    return order.length > 0 ? order : [...DEFAULT_HANGUP_ORDER];
}

export type HangupStepOutcome = 'accepted' | 'timeout' | 'failed' | 'skipped' | 'verified' | 'unverified';

export interface HangupStep {
    method: HangupMethod | 'verify' | 'local-clear';
    attempt?: number;
    outcome: HangupStepOutcome;
    detail?: string;
    at: string;
}

export interface HangupResult {
    ok: true;
    state: 'idle';
    method: HangupMethodUsed;
    verified: boolean;
    steps: HangupStep[];
}

export interface HangupIO {
    /** Local SIP (or ring) state, if known. */
    callState(): 'idle' | 'ring' | 'onCall' | string;
    sipAvailable(): boolean;
    /** Send 603 Decline while ringing, or BYE after answer. True when the final response or a matching 200 is done. */
    sipTerminate(timeoutMs: number): Promise<{ sent: 'bye' | 'reject' | 'none'; response: boolean; detail?: string }>;
    sipRetransmit(timeoutMs: number): Promise<{ response: boolean; detail?: string }>;
    isapiAvailable(): boolean;
    isapiHangup(cmd: 'hangUp' | 'reject' | 'cancel'): Promise<{ ok: boolean; detail?: string }>;
    sdkAvailable(): boolean;
    sdkHangup(cmd: 'hangUp' | 'reject' | 'cancel'): Promise<{ ok: boolean; detail?: string }>;
    getCallStatus(): Promise<CallState>;
    /** True when the local RTP send path is stopped. */
    rtpQuiet(): boolean;
    /** True when the doorbell has sent BYE or CANCEL for the current (or just-ended) call. */
    incomingTerminated(): boolean;
    /** Clear a leftover remote-ended flag from a previous call. */
    resetIncomingTerminated?(): void;
    /** Always run: drop the ring, stop the bridge, and idle the local dialog. */
    clearLocal(): Promise<void> | void;
    now(): string;
    sleep(ms: number): Promise<void>;
    onStep?(step: HangupStep): void;
}

const ISAPI_CMDS = ['hangUp', 'reject', 'cancel'] as const;
const SDK_CMDS = ['hangUp', 'reject', 'cancel'] as const;

/** Confirm the station is no longer in a live call. */
export async function verifyCallEnded(
    io: HangupIO,
    options: HangupOptions,
    giveUpAt = Date.now() + options.verifyTimeoutMs,
): Promise<{ verified: boolean; detail: string }> {
    const deadline = Math.min(Date.now() + options.verifyTimeoutMs, giveUpAt);
    let last = 'pending';
    for (;;) {
        if (io.incomingTerminated()) return { verified: true, detail: 'doorbell sent BYE or CANCEL' };
        const status = await raceTimeout(io.getCallStatus(), options.callTimeoutMs, 'unknown');
        last = `callStatus=${status}`;
        // 'unknown' means the read failed: never treat it as ended.
        if (status === 'idle') return { verified: true, detail: last };
        if (Date.now() >= deadline) return { verified: false, detail: last };
        const wait = Math.max(0, Math.min(options.verifyPollMs, deadline - Date.now()));
        if (wait === 0) return { verified: false, detail: last };
        await io.sleep(wait);
    }
}

async function raceTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((resolve) => {
                timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * Walks the configured hang-up chain, verifies after each accepted (or timed-out)
 * attempt, and always clears local ring/session state.
 */
export async function runHangup(io: HangupIO, options: HangupOptions = defaultHangupOptions()): Promise<HangupResult> {
    const steps: HangupStep[] = [];
    const attempts = Math.max(1, options.attempts);
    const giveUpAt = Date.now() + Math.max(1, options.deadlineMs);
    let method: HangupMethodUsed | undefined;
    let verified = false;
    io.resetIncomingTerminated?.();

    const record = (step: Omit<HangupStep, 'at'>): HangupStep => {
        const full: HangupStep = { ...step, at: io.now() };
        steps.push(full);
        io.onStep?.(full);
        return full;
    };

    for (const next of options.order) {
        if (verified) break;
        if (Date.now() >= giveUpAt) {
            record({ method: next, outcome: 'skipped', detail: 'hang-up deadline reached' });
            continue;
        }
        if (next === 'sip' || next === 'sip-retransmit') {
            if (!io.sipAvailable()) {
                record({ method: next, outcome: 'skipped', detail: 'no SIP dialog' });
                continue;
            }
        } else if (next === 'isapi' && !io.isapiAvailable()) {
            record({ method: next, outcome: 'skipped', detail: 'ISAPI transport is unavailable' });
            continue;
        } else if (next === 'sdk' && !io.sdkAvailable()) {
            record({ method: next, outcome: 'skipped', detail: 'SDK is not connected' });
            continue;
        }

        for (let attempt = 1; attempt <= attempts && !verified; attempt++) {
            const sent = await executeMethod(io, next, options);
            record({ method: next, attempt, outcome: sent.outcome, detail: sent.detail });
            if (sent.outcome === 'failed' && attempt < attempts) continue;
            const check = await verifyCallEnded(io, options, giveUpAt);
            record({
                method: 'verify',
                attempt,
                outcome: check.verified ? 'verified' : 'unverified',
                detail: check.detail,
            });
            if (check.verified) {
                verified = true;
                method = next;
            }
        }
    }

    await io.clearLocal();
    record({ method: 'local-clear', outcome: 'accepted', detail: 'ring and session cleared' });
    return {
        ok: true,
        state: 'idle',
        method: method ?? 'local-clear',
        verified,
        steps,
    };
}

async function executeMethod(
    io: HangupIO,
    method: HangupMethod,
    options: HangupOptions,
): Promise<{ outcome: 'accepted' | 'timeout' | 'failed'; detail: string }> {
    const sipTimeoutMs = options.sipTimeoutMs;
    const callTimeoutMs = options.callTimeoutMs;
    if (method === 'sip') {
        const result = await io.sipTerminate(sipTimeoutMs);
        if (result.sent === 'none') return { outcome: 'failed', detail: result.detail ?? 'nothing to send' };
        if (result.response) return { outcome: 'accepted', detail: result.detail ?? `${result.sent} completed` };
        return { outcome: 'timeout', detail: result.detail ?? `no 200 for ${result.sent}` };
    }
    if (method === 'sip-retransmit') {
        const result = await io.sipRetransmit(sipTimeoutMs);
        if (result.response) return { outcome: 'accepted', detail: 'retransmitted, 200 OK' };
        return { outcome: 'timeout', detail: result.detail ?? 'no 200 for retransmit' };
    }
    if (method === 'isapi') {
        const details: string[] = [];
        for (const cmd of ISAPI_CMDS) {
            const result = await raceTimeout(io.isapiHangup(cmd), callTimeoutMs, {
                ok: false,
                detail: 'callSignal timed out',
            });
            details.push(`${cmd}: ${result.ok ? 'accepted' : (result.detail ?? 'failed')}`);
            if (result.ok) return { outcome: 'accepted', detail: details.join('; ') };
        }
        return { outcome: 'failed', detail: details.join('; ') };
    }
    const details: string[] = [];
    for (const cmd of SDK_CMDS) {
        const result = await raceTimeout(io.sdkHangup(cmd), callTimeoutMs, {
            ok: false,
            detail: 'call-control timed out',
        });
        details.push(`${cmd}: ${result.ok ? 'accepted' : (result.detail ?? 'failed')}`);
        if (result.ok) return { outcome: 'accepted', detail: details.join('; ') };
    }
    return { outcome: 'failed', detail: details.join('; ') };
}
