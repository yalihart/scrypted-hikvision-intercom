/**
 * Lifetime of an answered SIP call: mute/resume talk without hanging up,
 * hang up after the last viewer stream has been closed for a grace period,
 * and hang up when a maximum call length is reached. Panel CANCEL/BYE and
 * an explicit API hang-up end the session without starting those timers.
 */

export type SipCallHangupReason = 'view-closed' | 'max-call-length';

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface SipCallTimers {
    setTimeout(fn: () => void, ms: number): TimerHandle;
    clearTimeout(handle: TimerHandle): void;
}

export interface SipCallSessionHooks {
    hangup(reason: SipCallHangupReason): void | Promise<void>;
    timers?: SipCallTimers;
}

export interface SipCallStartOptions {
    /** Seconds to wait after the last stream closes. 0 hangs up immediately. */
    hangupAfterViewClosedSec: number;
    /** Seconds after answer to force a hang-up. 0 disables the limit. */
    maxCallLengthSec: number;
}

export class SipCallSession {
    private active = false;
    private muted = false;
    private nextStreamId = 1;
    private readonly streams = new Set<number>();
    private grace?: TimerHandle;
    private maxTimer?: TimerHandle;
    private hangingUp = false;
    private hangupAfterViewClosedMs = 3_000;
    private maxCallLengthMs = 180_000;
    private readonly timers: SipCallTimers;

    constructor(private readonly hooks: SipCallSessionHooks) {
        this.timers = hooks.timers ?? {
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: (handle) => clearTimeout(handle),
        };
    }

    get isActive(): boolean {
        return this.active;
    }

    get isMuted(): boolean {
        return this.muted;
    }

    get openStreamCount(): number {
        return this.streams.size;
    }

    /** Begin timers for a newly answered call. Idempotent while the call is up. */
    start(options: SipCallStartOptions): void {
        if (this.active) return;
        this.active = true;
        this.muted = false;
        this.hangingUp = false;
        this.streams.clear();
        this.hangupAfterViewClosedMs = Math.max(0, options.hangupAfterViewClosedSec) * 1000;
        this.maxCallLengthMs = Math.max(0, options.maxCallLengthSec) * 1000;
        this.clearGrace();
        this.clearMax();
        if (this.maxCallLengthMs > 0) {
            this.maxTimer = this.timers.setTimeout(() => {
                this.maxTimer = undefined;
                this.requestHangup('max-call-length');
            }, this.maxCallLengthMs);
        }
    }

    /**
     * The call ended locally or the panel sent CANCEL/BYE. Clears timers and
     * does not invoke the hang-up hook again.
     */
    end(): void {
        this.active = false;
        this.muted = false;
        this.hangingUp = false;
        this.streams.clear();
        this.clearGrace();
        this.clearMax();
    }

    /** Talk stopped: keep the dialog and send silence. */
    mute(): void {
        if (this.active) this.muted = true;
    }

    /** Talk started again on the same call. */
    unmute(): void {
        if (this.active) this.muted = false;
    }

    /**
     * A HomeKit (or other) view/stream is open. Cancels a pending grace hang-up.
     * Call the returned `close` when that stream ends.
     */
    streamOpened(): { id: number; close: () => void } {
        if (!this.active) return { id: 0, close: () => undefined };
        const id = this.nextStreamId++;
        this.streams.add(id);
        this.clearGrace();
        return { id, close: () => this.streamClosed(id) };
    }

    streamClosed(id: number): void {
        if (!this.streams.delete(id)) return;
        if (this.active && this.streams.size === 0) this.armGrace();
    }

    private armGrace(): void {
        this.clearGrace();
        this.grace = this.timers.setTimeout(() => {
            this.grace = undefined;
            if (this.active && this.streams.size === 0) this.requestHangup('view-closed');
        }, this.hangupAfterViewClosedMs);
    }

    private requestHangup(reason: SipCallHangupReason): void {
        if (!this.active || this.hangingUp) return;
        this.hangingUp = true;
        this.active = false;
        this.muted = false;
        this.streams.clear();
        this.clearGrace();
        this.clearMax();
        void this.hooks.hangup(reason);
    }

    private clearGrace(): void {
        if (this.grace !== undefined) {
            this.timers.clearTimeout(this.grace);
            this.grace = undefined;
        }
    }

    private clearMax(): void {
        if (this.maxTimer !== undefined) {
            this.timers.clearTimeout(this.maxTimer);
            this.maxTimer = undefined;
        }
    }
}
