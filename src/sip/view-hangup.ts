/**
 * Hang-up-after-view-closed when the prebuffer mixin hides HomeKit stream
 * disconnects. The plugin cannot see the mixin client count, so closing the
 * view is inferred from stopIntercom, with a short ignore window so a failed
 * or immediately-retracted startIntercom (Press #5) does not hang up.
 *
 * Toggling Talk off and keeping the view open will therefore hang up after
 * the grace period. A stop that follows a start within the ignore window
 * does not arm grace; a later stop (or max call length / panel BYE / API)
 * still ends the call.
 */

export const IGNORE_RAPID_INTERCOM_STOP_MS = 2_000;

export class IntercomHangupGate {
    private lastStartAt = 0;

    constructor(private readonly now: () => number = () => Date.now()) {}

    onStartIntercom(): void {
        this.lastStartAt = this.now();
    }

    /** Whether this stopIntercom should close the logical call view. */
    onStopIntercom(): 'close-view' | 'ignore' {
        if (this.lastStartAt === 0) return 'ignore';
        if (this.now() - this.lastStartAt <= IGNORE_RAPID_INTERCOM_STOP_MS) return 'ignore';
        return 'close-view';
    }

    reset(): void {
        this.lastStartAt = 0;
    }
}
