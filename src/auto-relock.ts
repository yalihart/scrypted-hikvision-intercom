/**
 * Optional auto re-lock for Hikvision doorbell lock devices.
 *
 * Each lock stores its delay under AUTO_RELOCK_SETTING_KEY. A missing or blank value
 * means the default of 4 seconds (Yali's decision for this plugin, Nov 2026); 0 turns
 * auto re-lock off; 1–300 re-locks the door that many seconds after an unlock.
 * A stored value that cannot be used turns auto re-lock off and produces a warning
 * for the console and settings UI, because guessing a delay for a gate is unsafe.
 *
 * Carried over from the @vityevato/hikvision-doorbell fork; only the default changed.
 */

export const AUTO_RELOCK_SETTING_KEY = 'autoRelockDelaySeconds';
export const AUTO_RELOCK_OFF = 0;
export const AUTO_RELOCK_DEFAULT_SECONDS = 4;
export const AUTO_RELOCK_MIN_SECONDS = 1;
export const AUTO_RELOCK_MAX_SECONDS = 300;
export const AUTO_RELOCK_SETTING_TITLE = 'Auto re-lock after unlock (seconds)';
export const AUTO_RELOCK_SETTING_PLACEHOLDER = `${AUTO_RELOCK_DEFAULT_SECONDS} (default)`;

export interface TimerClock {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

export interface ResolvedAutoRelockDelay {
    /** Delay in seconds; 0 means auto re-lock is off. */
    seconds: number;
    /** Set when a stored value could not be used and auto re-lock was turned off. */
    warning?: string;
}

export type ValidatedAutoRelockDelay = { ok: true; seconds: number } | { ok: false; error: string };

/** True for a value that was never set (missing or blank). */
export function isAutoRelockUnset(raw: unknown): boolean {
    return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
}

/** Shows a raw stored value in messages, quoted as JSON where possible. */
export function formatAutoRelockRaw(raw: unknown): string {
    try {
        return JSON.stringify(raw) ?? String(raw);
    } catch {
        return String(raw);
    }
}

function parseDelay(raw: unknown): { ok: true; seconds: number } | { ok: false; reason: string } {
    if (typeof raw === 'boolean' || typeof raw === 'object') return { ok: false, reason: 'value is not a number' };

    const asNumber = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(asNumber)) return { ok: false, reason: 'value is not a number' };
    if (!Number.isInteger(asNumber)) return { ok: false, reason: 'value must be a whole number of seconds' };
    if (asNumber === AUTO_RELOCK_OFF) return { ok: true, seconds: AUTO_RELOCK_OFF };
    if (asNumber < AUTO_RELOCK_MIN_SECONDS || asNumber > AUTO_RELOCK_MAX_SECONDS) {
        return {
            ok: false,
            reason: `value is outside the allowed range 0 (off) or ${AUTO_RELOCK_MIN_SECONDS}–${AUTO_RELOCK_MAX_SECONDS}`,
        };
    }
    return { ok: true, seconds: asNumber };
}

/**
 * Resolve the delay used after an unlock. Missing and blank mean the default; 0 means off.
 * A stored value that cannot be used means off, with a warning.
 */
export function resolveAutoRelockDelay(raw: unknown): ResolvedAutoRelockDelay {
    if (isAutoRelockUnset(raw)) return { seconds: AUTO_RELOCK_DEFAULT_SECONDS };

    const parsed = parseDelay(raw);
    if (parsed.ok === true) return { seconds: parsed.seconds };

    return {
        seconds: AUTO_RELOCK_OFF,
        warning: `Invalid auto re-lock delay ${formatAutoRelockRaw(raw)} (${parsed.reason}); auto re-lock is off until it is set to 0–${AUTO_RELOCK_MAX_SECONDS}.`,
    };
}

/**
 * Validate a value being saved from the settings UI.
 * Blank restores the default, 0 turns auto re-lock off. Invalid input is rejected (not clamped).
 */
export function validateAutoRelockDelayInput(raw: unknown): ValidatedAutoRelockDelay {
    if (isAutoRelockUnset(raw)) return { ok: true, seconds: AUTO_RELOCK_DEFAULT_SECONDS };

    const parsed = parseDelay(raw);
    if (parsed.ok === false) {
        return {
            ok: false,
            error: `Auto re-lock must be 0 (off) or a whole number of seconds between ${AUTO_RELOCK_MIN_SECONDS} and ${AUTO_RELOCK_MAX_SECONDS} (got ${formatAutoRelockRaw(raw)}).`,
        };
    }
    return { ok: true, seconds: parsed.seconds };
}

/** The settings UI description, including a warning when the stored value is unusable. */
export function autoRelockSettingDescription(raw: unknown): string {
    const base = `Lock this door again automatically this many seconds after it is unlocked from Scrypted, HomeKit or the door station. Leave blank for the default (${AUTO_RELOCK_DEFAULT_SECONDS} s); set 0 to turn auto re-lock off. Allowed: ${AUTO_RELOCK_MIN_SECONDS}–${AUTO_RELOCK_MAX_SECONDS} seconds.`;
    const resolved = resolveAutoRelockDelay(raw);
    if (resolved.warning) return `${base} Warning: ${resolved.warning}`;
    return base;
}

/**
 * Single-slot timer. arm() always cancels a pending timer first, so repeated
 * unlocks reset the delay instead of stacking callbacks.
 */
export class AutoRelockTimer {
    private handle: unknown = undefined;

    constructor(private readonly clock: TimerClock = globalThis) {}

    /** True while a re-lock is pending. */
    get isArmed(): boolean {
        return this.handle !== undefined;
    }

    /** Starts (or restarts) the countdown. */
    arm(delaySeconds: number, onFire: () => void): void {
        this.cancel();
        this.handle = this.clock.setTimeout(() => {
            this.handle = undefined;
            onFire();
        }, delaySeconds * 1000);
    }

    /** Cancels a pending re-lock, if any. */
    cancel(): void {
        if (this.handle !== undefined) {
            this.clock.clearTimeout(this.handle);
            this.handle = undefined;
        }
    }
}
