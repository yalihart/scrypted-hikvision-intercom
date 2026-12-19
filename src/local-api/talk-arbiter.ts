/**
 * Single-owner talk lease arbitration between HomeKit Intercom and Local API
 * WebRTC sessions.
 *
 * The Hikvision DS-KV9503-WBE1 only supports one active two-way audio session
 * at a time. HomeKit always wins (preempting any API session cleanly); an API
 * session never preempts HomeKit or another active API session (returns 409).
 * API leases expire automatically after an idle timeout if no audio arrives.
 */

import type { TalkOwner, TalkRoute, TalkStatus } from './types';

export const DEFAULT_TALK_IDLE_MS = 10_000;

export type TalkAcquireResult = { ok: true; preemptedSessionId?: string } | { ok: false; currentOwner: TalkOwner };

export interface TalkArbiterTimers {
    setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface TalkArbiterHooks {
    idleMs?: number;
    timers?: TalkArbiterTimers;
    onChange?: (status: TalkStatus, reason?: string) => void;
    onPreempted?: (sessionId: string) => void;
    onExpired?: (sessionId: string) => void;
}

export function apiTalkOwner(sessionId: string): `api:${string}` {
    return `api:${sessionId}`;
}

export function sessionIdFromTalkOwner(owner: TalkOwner): string | undefined {
    return owner.startsWith('api:') ? owner.slice(4) : undefined;
}

export class TalkArbiter {
    private owner: TalkOwner = 'none';
    private route: TalkRoute = 'none';
    private idleTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly idleMs: number;
    private readonly timers: TalkArbiterTimers;

    constructor(private readonly hooks: TalkArbiterHooks = {}) {
        this.idleMs = hooks.idleMs ?? DEFAULT_TALK_IDLE_MS;
        this.timers = hooks.timers ?? {
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: (handle) => clearTimeout(handle),
        };
    }

    status(): TalkStatus {
        return { owner: this.owner, route: this.route };
    }

    acquire(owner: Exclude<TalkOwner, 'none'>, route: Exclude<TalkRoute, 'none'>): TalkAcquireResult {
        if (owner === 'homekit') {
            const preemptedSessionId = sessionIdFromTalkOwner(this.owner);
            const changed = this.owner !== 'homekit' || this.route !== route;
            this.clearIdleTimer();
            this.owner = 'homekit';
            this.route = route;
            if (preemptedSessionId) {
                this.hooks.onPreempted?.(preemptedSessionId);
            }
            if (changed) {
                this.hooks.onChange?.(this.status(), preemptedSessionId ? 'preempted by HomeKit' : undefined);
            }
            return { ok: true, preemptedSessionId };
        }

        if (this.owner !== 'none' && this.owner !== owner) {
            return { ok: false, currentOwner: this.owner };
        }

        const changed = this.owner !== owner || this.route !== route;
        this.owner = owner;
        this.route = route;
        this.armIdleTimer(owner);
        if (changed) {
            this.hooks.onChange?.(this.status());
        }
        return { ok: true };
    }

    /** Refreshes the idle expiry timer for an active API talk owner. */
    touch(owner: TalkOwner): void {
        if (this.owner !== owner || !owner.startsWith('api:')) return;
        this.armIdleTimer(owner as `api:${string}`);
    }

    /** Updates the route (e.g. sdk -> sip) for the current owner. */
    setRoute(owner: TalkOwner, route: Exclude<TalkRoute, 'none'>, reason?: string): boolean {
        if (this.owner !== owner) return false;
        if (this.route === route) return true;
        this.route = route;
        this.hooks.onChange?.(this.status(), reason);
        return true;
    }

    /** Releases the lease if currently held by `owner`. */
    release(owner: TalkOwner, reason?: string): boolean {
        if (this.owner !== owner) return false;
        this.clearIdleTimer();
        this.owner = 'none';
        this.route = 'none';
        this.hooks.onChange?.(this.status(), reason);
        return true;
    }

    /** Stops timers and clears any lease (used on shutdown). */
    stop(): void {
        this.clearIdleTimer();
        this.owner = 'none';
        this.route = 'none';
    }

    private armIdleTimer(owner: `api:${string}`): void {
        this.clearIdleTimer();
        if (this.idleMs <= 0) return;
        this.idleTimer = this.timers.setTimeout(() => {
            this.idleTimer = undefined;
            if (this.owner !== owner) return;
            const sessionId = sessionIdFromTalkOwner(owner);
            this.owner = 'none';
            this.route = 'none';
            if (sessionId) this.hooks.onExpired?.(sessionId);
            this.hooks.onChange?.(this.status(), 'talk lease expired (idle)');
        }, this.idleMs);
    }

    private clearIdleTimer(): void {
        if (!this.idleTimer) return;
        this.timers.clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
    }
}
