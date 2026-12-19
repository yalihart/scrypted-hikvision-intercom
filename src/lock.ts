/**
 * Door lock child device. The relay is driven by DoorController; the lock state
 * follows both our own commands and the doorbell's unlock/lock events.
 *
 * Unlike the old plugin, the lock does not send a "close" command when it loads:
 * the plugin never writes to the doorbell unless a user or automation asks.
 */

import { Lock, LockState, Readme, ScryptedDeviceBase, ScryptedInterface, Setting, Settings } from '@scrypted/sdk';
import {
    AUTO_RELOCK_MAX_SECONDS,
    AUTO_RELOCK_OFF,
    AUTO_RELOCK_SETTING_KEY,
    AUTO_RELOCK_SETTING_PLACEHOLDER,
    AUTO_RELOCK_SETTING_TITLE,
    AutoRelockTimer,
    autoRelockSettingDescription,
    isAutoRelockUnset,
    resolveAutoRelockDelay,
    validateAutoRelockDelayInput,
} from './auto-relock';
import { readReadme } from './readme';

/** Setting: how long the station holds the relay open for one "open" (its door open duration). */
export const RELAY_OPEN_SETTING_KEY = 'relayOpenSeconds';
/** Hikvision's factory default door open duration. */
export const DEFAULT_RELAY_OPEN_SECONDS = 5;

/** A door command the lock knows was sent, by this plugin or reported by the station. */
export type DoorCommandKind = 'open' | 'close' | 'alwaysOpen' | 'alwaysClose' | 'resume';

/** What a lock needs from its doorbell. */
export interface LockHost {
    controlDoor(doorNo: number, action: 'open' | 'close'): Promise<void>;
}

export class HikvisionSdkLock extends ScryptedDeviceBase implements Lock, Readme, Settings {
    static readonly deviceInterfaces = [ScryptedInterface.Lock, ScryptedInterface.Settings, ScryptedInterface.Readme];

    private readonly autoRelock = new AutoRelockTimer();
    /** When the relay was last opened (our unlock or a station unlock event). */
    private lastUnlockAt: number | undefined;
    /** True after an "always open" command until a close/resume/always-close or a lock event. */
    private heldOpen = false;
    /** True when an auto re-lock failed since the last unlock. Never cleared by a door contact. */
    private relockFailed = false;
    /** The door contact's last report; undefined until one arrives. */
    private doorClosed: boolean | undefined;
    private closedCheck: NodeJS.Timeout | undefined;

    constructor(
        nativeId: string,
        private readonly doorbell: LockHost,
        readonly doorNo: number,
    ) {
        super(nativeId);
        // Hikvision relays rest closed, so Locked is the honest default until an event says otherwise.
        this.lockState ??= LockState.Locked;
    }

    /** Stores an imported delay if this lock has none yet. */
    seedAutoRelockDelay(raw: string | undefined): void {
        if (raw !== undefined && isAutoRelockUnset(this.storage.getItem(AUTO_RELOCK_SETTING_KEY))) {
            this.storage.setItem(AUTO_RELOCK_SETTING_KEY, raw);
        }
    }

    async getReadmeMarkdown(): Promise<string> {
        return readReadme('LOCK_README.md');
    }

    async getSettings(): Promise<Setting[]> {
        const stored = this.storage.getItem(AUTO_RELOCK_SETTING_KEY);
        const resolved = resolveAutoRelockDelay(stored);
        const status: Setting[] = this.relockFailed
            ? [
                  {
                      key: 'relockStatus',
                      title: 'Auto re-lock',
                      value: 'FAILED: the last auto re-lock command did not go through. The lock may still be open.',
                      readonly: true,
                  },
              ]
            : [];
        return [
            ...status,
            {
                key: AUTO_RELOCK_SETTING_KEY,
                title: AUTO_RELOCK_SETTING_TITLE,
                description: autoRelockSettingDescription(stored),
                type: 'number',
                range: [AUTO_RELOCK_OFF, AUTO_RELOCK_MAX_SECONDS],
                placeholder: AUTO_RELOCK_SETTING_PLACEHOLDER,
                // Blank shows the default placeholder; a bad stored value is shown as-is next to its warning.
                value: isAutoRelockUnset(stored)
                    ? undefined
                    : resolved.warning
                      ? (stored ?? undefined)
                      : resolved.seconds,
            },
            {
                key: RELAY_OPEN_SETTING_KEY,
                title: 'Relay open time (seconds)',
                description:
                    "The station's door open duration. A closed door contact only counts as Locked once this time has passed since the last unlock.",
                type: 'number',
                range: [1, 255],
                placeholder: `${DEFAULT_RELAY_OPEN_SECONDS} (default)`,
                value: this.storage.getItem(RELAY_OPEN_SETTING_KEY) || undefined,
            },
        ];
    }

    private relayOpenMs(): number {
        const seconds = Number(this.storage.getItem(RELAY_OPEN_SETTING_KEY) || DEFAULT_RELAY_OPEN_SECONDS);
        return (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_RELAY_OPEN_SECONDS) * 1000;
    }

    async putSetting(key: string, value: unknown): Promise<void> {
        if (key === RELAY_OPEN_SETTING_KEY) {
            const text = String(value ?? '').trim();
            const seconds = Number(text);
            if (text && !(Number.isInteger(seconds) && seconds >= 1 && seconds <= 255)) {
                throw new Error('Relay open time must be a whole number of seconds from 1 to 255');
            }
            this.storage.setItem(RELAY_OPEN_SETTING_KEY, text);
            void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
            return;
        }
        if (key !== AUTO_RELOCK_SETTING_KEY) throw new Error(`Unknown lock setting ${key}`);
        const validated = validateAutoRelockDelayInput(value);
        if (validated.ok === false) throw new Error(validated.error);
        // Blank stays blank so it keeps following the default.
        this.storage.setItem(AUTO_RELOCK_SETTING_KEY, isAutoRelockUnset(value) ? '' : String(validated.seconds));
        void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
    }

    async lock(): Promise<void> {
        this.autoRelock.cancel();
        await this.doorbell.controlDoor(this.doorNo, 'close');
        this.noteCommand('close');
        this.relockFailed = false;
        this.setLocked();
    }

    async unlock(): Promise<void> {
        // A re-lock pending from an earlier unlock must not fire while this open is in flight.
        this.autoRelock.cancel();
        await this.doorbell.controlDoor(this.doorNo, 'open');
        this.noteCommand('open');
        this.onUnlocked();
    }

    /** Called for our own unlocks and for unlock events from the station (face, card, app...). */
    onUnlocked(): void {
        this.lastUnlockAt = Date.now();
        this.relockFailed = false;
        this.lockState = LockState.Unlocked;
        this.armAutoRelock();
        this.scheduleClosedCheck();
    }

    /** Called when the station reports the lock closed: real evidence, so it is trusted. */
    onLocked(): void {
        this.autoRelock.cancel();
        this.heldOpen = false;
        if (this.relockFailed) this.console.info(`Door ${this.doorNo}: the station reports it locked again`);
        this.relockFailed = false;
        this.setLocked();
    }

    /** Records a door command sent by us or reported by the station. */
    noteCommand(command: DoorCommandKind): void {
        if (command === 'alwaysOpen') {
            this.heldOpen = true;
            this.autoRelock.cancel();
            this.lockState = LockState.Unlocked;
        } else if (command !== 'open') {
            this.heldOpen = false;
        }
    }

    /** Called when this door's contact reports open. */
    onDoorOpened(): void {
        this.doorClosed = false;
    }

    /**
     * Called when this door's contact reports closed. A closed door does not prove the
     * bolt is locked, so Locked is only inferred when all of these hold:
     * - the relay open time has passed since the last unlock (checked again when it
     *   ends, if the door closed sooner),
     * - the door is not held open by an "always open" command,
     * - no auto re-lock is pending (it will send a real close instead), and
     * - no auto re-lock has failed since the last unlock (that stays visible).
     */
    onDoorClosed(): void {
        this.doorClosed = true;
        this.inferLockedFromDoor();
    }

    private inferLockedFromDoor(): void {
        if (this.lockState !== LockState.Unlocked || this.doorClosed !== true) return;
        if (this.autoRelock.isArmed) return;
        if (this.relockFailed) {
            this.console.error(
                `Door ${this.doorNo} closed, but the last auto re-lock FAILED; still reporting Unlocked`,
            );
            return;
        }
        if (this.heldOpen) {
            this.console.info(`Door ${this.doorNo} closed, but it is set to always open; still reporting Unlocked`);
            return;
        }
        if (this.lastUnlockAt === undefined) return; // unknown unlock time (e.g. after a restart)
        const remaining = this.lastUnlockAt + this.relayOpenMs() - Date.now();
        if (remaining > 0) {
            this.scheduleClosedCheck(remaining);
            return;
        }
        this.console.info(`Door ${this.doorNo} closed after the relay open time; reporting it Locked`);
        this.setLocked();
    }

    /** Re-evaluates a closed door once the relay open time has passed. */
    private scheduleClosedCheck(delayMs = this.relayOpenMs()): void {
        clearTimeout(this.closedCheck);
        this.closedCheck = setTimeout(() => {
            this.closedCheck = undefined;
            this.inferLockedFromDoor();
        }, delayMs);
        this.closedCheck.unref?.();
    }

    private setLocked(): void {
        clearTimeout(this.closedCheck);
        this.closedCheck = undefined;
        this.lockState = LockState.Locked;
    }

    /**
     * Arms (or resets) the auto re-lock timer from this lock's own setting. When it fires
     * the lock command is really sent, because reporting Locked while the relay is still
     * held open would be unsafe.
     */
    private armAutoRelock(): void {
        const resolved = resolveAutoRelockDelay(this.storage.getItem(AUTO_RELOCK_SETTING_KEY));
        if (resolved.warning) this.console.warn(resolved.warning);
        if (resolved.seconds === AUTO_RELOCK_OFF) {
            this.autoRelock.cancel();
            return;
        }
        this.autoRelock.arm(resolved.seconds, () => {
            this.lock().catch((error) => {
                // Keep the failure visible: stay Unlocked and never let a door contact hide it.
                this.relockFailed = true;
                this.lockState = LockState.Unlocked;
                this.console.error(`Auto re-lock of door ${this.doorNo} FAILED; the lock may still be open:`, error);
                void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
            });
        });
        this.console.info(`Door ${this.doorNo} will re-lock in ${resolved.seconds} s`);
    }

    /** Drops a pending auto re-lock when the device goes away. */
    release(): void {
        this.autoRelock.cancel();
        clearTimeout(this.closedCheck);
    }
}
