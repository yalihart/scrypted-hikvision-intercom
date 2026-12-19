/**
 * Limits automatic plugin restarts after SDK failures (S4) so a broken SDK or doorbell
 * cannot put the plugin into a restart loop. Fatal timestamps are kept in the provider's
 * storage because each restart starts a new process.
 *
 * Rule: after FATAL_LIMIT fatal errors within FATAL_WINDOW_MS, no more restarts are
 * requested. That stays in force until the user acts: the "Resume automatic restarts"
 * button, or reloading the plugin (while suspended the plugin never restarts itself, so
 * any reload must come from the user or the server).
 */

export const FATAL_LIMIT = 3;
export const FATAL_WINDOW_MS = 10 * 60_000;
export const FATAL_TIMES_KEY = 'sdkFatalTimes';
export const RESTARTS_SUSPENDED_KEY = 'sdkRestartsSuspended';

interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export type FatalDecision = { restart: true; count: number } | { restart: false; count: number };

export class RestartGuard {
    constructor(
        private readonly storage: StorageLike,
        private readonly now: () => number = Date.now,
    ) {}

    /** True while automatic restarts are stopped. */
    get suspended(): boolean {
        return this.storage.getItem(RESTARTS_SUSPENDED_KEY) === 'true';
    }

    /**
     * Call once when the plugin loads. A load while suspended was started by the user
     * (or a server restart), which counts as the manual reset. Returns true if it reset.
     */
    onPluginLoad(): boolean {
        if (!this.suspended) return false;
        this.reset();
        return true;
    }

    /** Records one fatal SDK error and says whether a restart may be requested. */
    recordFatal(): FatalDecision {
        const now = this.now();
        const times = [...this.recentTimes(now), now];
        this.storage.setItem(FATAL_TIMES_KEY, JSON.stringify(times));
        if (this.suspended || times.length >= FATAL_LIMIT) {
            this.storage.setItem(RESTARTS_SUSPENDED_KEY, 'true');
            return { restart: false, count: times.length };
        }
        return { restart: true, count: times.length };
    }

    /** Clears the history and lifts the suspension (manual action). */
    reset(): void {
        this.storage.removeItem(FATAL_TIMES_KEY);
        this.storage.removeItem(RESTARTS_SUSPENDED_KEY);
    }

    /** A user-facing status line while suspended, else undefined. */
    status(): string | undefined {
        if (!this.suspended) return undefined;
        return (
            `STOPPED: HCNetSDK failed ${FATAL_LIMIT} times within ${FATAL_WINDOW_MS / 60_000} minutes, so automatic ` +
            'restarts are off. Check the plugin log, then press "Resume automatic restarts" or reload the plugin.'
        );
    }

    private recentTimes(now: number): number[] {
        let stored: unknown;
        try {
            stored = JSON.parse(this.storage.getItem(FATAL_TIMES_KEY) ?? '[]');
        } catch {
            stored = [];
        }
        return Array.isArray(stored)
            ? stored.filter((t): t is number => typeof t === 'number' && now - t < FATAL_WINDOW_MS && t <= now)
            : [];
    }
}
