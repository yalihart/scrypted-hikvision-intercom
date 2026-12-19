/**
 * Turns raw SDK alarms into doorbell events.
 *
 * Ring sources, in priority order (DESIGN.md §4):
 *  1. COMM_ALARM_VIDEO_INTERCOM byAlarmType 17 (doorbell ringing) / 18 (dismissed)
 *  2. ACS MINOR_DOORBELL_RINGING (handled by the ACS map when the device sends it)
 *  3. optional callStatus polling (doorbell.ts), for stations in ISAPI Transparent mode
 *
 * On the KV9503-WBE1 we have recorded motion as COMM_ALARM_V30 type 3, door and unlock
 * activity as COMM_UPLOAD_VIDEO_INTERCOM_EVENT, and door alarms as
 * COMM_ALARM_VIDEO_INTERCOM (see test/fixtures/alarms-kv9503.json).
 */

import { AlarmCommand, AlarmV30Type, IntercomAlarmType, IntercomEventType } from './sdk/constants';
import {
    decodeAcsAlarm,
    decodeAlarmV30Type,
    decodeIntercomAlarm,
    decodeIntercomEvent,
    type DeviceTime,
} from './sdk/structs';
import { classifyAcsEvent, describeAcsEvent, HikvisionDoorbellEvent, type AcsEventContext } from './event-codes';
import {
    identifyUnlockActor,
    unlockSourceFromAcs,
    unlockSourceFromType,
    unlockTypeLabel,
    type UnlockSource,
} from './unlock-source';

/** Something the doorbell device and its child devices react to. */
export type DoorbellEvent =
    | { kind: 'motion' }
    | { kind: 'ring' }
    | { kind: 'ring-ended' }
    | { kind: 'tamper' }
    | { kind: 'unlocked'; doorNo: number; source: UnlockSource; lockName?: string; person?: string; card?: string }
    | { kind: 'locked'; doorNo: number }
    | { kind: 'door-opened'; doorNo: number }
    | { kind: 'door-closed'; doorNo: number }
    | { kind: 'door-not-closed'; doorNo: number }
    | { kind: 'door-forced'; doorNo: number }
    | { kind: 'access-denied'; doorNo: number }
    | { kind: 'door-command'; doorNo: number; command: 'open' | 'close' | 'alwaysOpen' | 'alwaysClose' };

/**
 * ACS operation log entries for remote door commands (MAJOR_OPERATION 0x3,
 * MINOR_REMOTE_OPEN_DOOR 0x400 … MINOR_REMOTE_ALWAYS_CLOSE 0x403 in HCNetSDK.h).
 * Not yet seen from the KV9503; used so an "always open" set from another app is known.
 */
const REMOTE_DOOR_COMMANDS: Record<number, 'open' | 'close' | 'alwaysOpen' | 'alwaysClose'> = {
    0x400: 'open',
    0x401: 'close',
    0x402: 'alwaysOpen',
    0x403: 'alwaysClose',
};
const ACS_MAJOR_OPERATION = 3;

/** A decoded alarm: the event (if any) and a console line explaining it. */
export interface DecodedAlarm {
    event?: DoorbellEvent;
    description: string;
    /** The device's own timestamp of the event, when the payload carries one. */
    time?: DeviceTime;
    /** JPEG from the alarm payload, when the worker copied one. */
    picture?: Uint8Array;
}

function formatTime(time: DeviceTime): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${time.year}-${pad(time.month)}-${pad(time.day)} ${pad(time.hour)}:${pad(time.minute)}:${pad(time.second)}`;
}

/** Maps the fork's ACS event enum onto DoorbellEvent. */
function fromAcsEvent(
    event: HikvisionDoorbellEvent,
    doorNo: number,
    major?: number,
    minor?: number,
): DoorbellEvent | undefined {
    switch (event) {
        case HikvisionDoorbellEvent.Motion:
            return { kind: 'motion' };
        case HikvisionDoorbellEvent.CaseTamperAlert:
            return { kind: 'tamper' };
        case HikvisionDoorbellEvent.Unlock:
            return {
                kind: 'unlocked',
                doorNo,
                source: (major !== undefined && minor !== undefined && unlockSourceFromAcs(major, minor)) || 'other',
            };
        case HikvisionDoorbellEvent.Lock:
            return { kind: 'locked', doorNo };
        case HikvisionDoorbellEvent.DoorOpened:
            return { kind: 'door-opened', doorNo };
        case HikvisionDoorbellEvent.DoorClosed:
            return { kind: 'door-closed', doorNo };
        case HikvisionDoorbellEvent.DoorAbnormalOpened:
            return { kind: 'door-forced', doorNo };
        case HikvisionDoorbellEvent.AccessDenied:
            return { kind: 'access-denied', doorNo };
        default:
            return undefined;
    }
}

function decodeAcs(bytes: Uint8Array, ctx: AcsEventContext): DecodedAlarm {
    const acs = decodeAcsAlarm(bytes);
    const doorNo = acs.doorNo || 1;
    const remote = acs.major === ACS_MAJOR_OPERATION ? REMOTE_DOOR_COMMANDS[acs.minor] : undefined;
    if (remote) {
        return {
            event: { kind: 'door-command', doorNo, command: remote },
            description: `Door ${doorNo}: remote ${remote} command at ${formatTime(acs.time)}`,
        };
    }
    // The SDK only delivers live events (bySupport bit 1 cleared), so every event is current.
    const context = { ...ctx, currentEvent: true };
    const described = describeAcsEvent(acs.major, acs.minor, doorNo, context);
    const classified = classifyAcsEvent(acs.major, acs.minor, context);
    return {
        event: classified === undefined ? undefined : fromAcsEvent(classified, doorNo, acs.major, acs.minor),
        description: `${described.message} at ${formatTime(acs.time)}`,
    };
}

function decodeIntercomAlarmEvent(bytes: Uint8Array): DecodedAlarm {
    const alarm = decodeIntercomAlarm(bytes);
    const at = `at ${formatTime(alarm.time)}`;
    switch (alarm.alarmType) {
        case IntercomAlarmType.DoorbellRinging:
            return { event: { kind: 'ring' }, description: `Doorbell ringing ${at}` };
        case IntercomAlarmType.DismissIncomingCall:
            return { event: { kind: 'ring-ended' }, description: `Incoming call dismissed ${at}` };
        case IntercomAlarmType.Tampering:
        case IntercomAlarmType.AccessControlTampering:
            return { event: { kind: 'tamper' }, description: `Tamper alarm ${at}` };
        case IntercomAlarmType.DoorOpenByExternalForce:
            return { event: { kind: 'door-forced', doorNo: 1 }, description: `Door opened by force ${at}` };
        case IntercomAlarmType.DoorNotClosed:
            return { event: { kind: 'door-not-closed', doorNo: 1 }, description: `Door left open ${at}` };
        default:
            return { description: `Intercom alarm type ${alarm.alarmType} ${at}` };
    }
}

function decodeIntercomEventEvent(bytes: Uint8Array): DecodedAlarm {
    const event = decodeIntercomEvent(bytes);
    const at = `at ${formatTime(event.time)}`;
    if (event.unlock) {
        const doorNo = event.unlock.lockIndex + 1;
        const source = unlockSourceFromType(event.unlock.unlockType);
        const label = unlockTypeLabel(event.unlock.unlockType);
        const name = event.unlock.lockName ? ` (${event.unlock.lockName})` : '';
        const actor = identifyUnlockActor(source, event.unlock.controlSource);
        return {
            event: {
                kind: 'unlocked',
                doorNo,
                source,
                lockName: event.unlock.lockName || undefined,
                ...actor,
            },
            description: `Door ${doorNo}${name} unlocked by ${label} ${at}`,
        };
    }
    if (event.eventType === IntercomEventType.MagneticDoorStatus && event.doorOpen !== undefined) {
        // The payload carries no door number; single-door stations such as the KV9503 use door 1.
        return event.doorOpen
            ? { event: { kind: 'door-opened', doorNo: 1 }, description: `Door contact open ${at}` }
            : { event: { kind: 'door-closed', doorNo: 1 }, description: `Door contact closed ${at}` };
    }
    if (event.eventType === IntercomEventType.AuthenticationLog) {
        return { description: `Authentication event ${at}` };
    }
    return { description: `Intercom event type ${event.eventType} ${at}` };
}

/** Decodes one alarm from the message callback. Unknown alarms get a description and no event. */
export function decodeAlarm(
    command: number,
    bytes: Uint8Array,
    ctx: AcsEventContext = {},
    picture?: Uint8Array,
): DecodedAlarm {
    const decoded = decodeAlarmBody(command, bytes, ctx);
    if (picture && picture.length) decoded.picture = picture;
    return decoded;
}

function decodeAlarmBody(command: number, bytes: Uint8Array, ctx: AcsEventContext): DecodedAlarm {
    switch (command) {
        case AlarmCommand.AlarmV30: {
            const type = decodeAlarmV30Type(bytes);
            return type === AlarmV30Type.MotionDetection
                ? { event: { kind: 'motion' }, description: 'Motion detected' }
                : { description: `Alarm (V30) type ${type}` };
        }
        case AlarmCommand.Acs:
            return { ...decodeAcs(bytes, ctx), time: decodeAcsAlarm(bytes).time };
        case AlarmCommand.VideoIntercomAlarm:
            return { ...decodeIntercomAlarmEvent(bytes), time: decodeIntercomAlarm(bytes).time };
        case AlarmCommand.VideoIntercomEvent:
            return { ...decodeIntercomEventEvent(bytes), time: decodeIntercomEvent(bytes).time };
        default:
            return { description: `Unhandled alarm 0x${command.toString(16)} (${bytes.length} bytes)` };
    }
}

/** Timer functions, injectable for tests. */
export interface TrackerTimers {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}

const realTimers: TrackerTimers = {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Motion on/off from discrete motion events: on after `pingsNeeded` events, off
 * `timeoutMs` after the last one (the old plugin's "motion pings" and "motion timeout").
 */
export class MotionTracker {
    private pings = 0;
    private timer: unknown;
    private active = false;

    constructor(
        private readonly options: () => { pingsNeeded: number; timeoutMs: number },
        private readonly onChange: (active: boolean) => void,
        private readonly timers: TrackerTimers = realTimers,
    ) {}

    /** Records one motion event. */
    motion(): void {
        const { pingsNeeded, timeoutMs } = this.options();
        this.pings++;
        if (!this.active && this.pings >= pingsNeeded) {
            this.active = true;
            this.onChange(true);
        }
        if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
        this.timer = this.timers.setTimeout(() => this.reset(), timeoutMs);
    }

    /** Turns motion off and forgets pending events. */
    reset(): void {
        if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
        this.timer = undefined;
        this.pings = 0;
        if (this.active) {
            this.active = false;
            this.onChange(false);
        }
    }
}

/** A ring longer than this is treated as over, in case the "dismissed" alarm never comes. */
export const MAX_RING_MS = 60_000;

/** Ringing on/off, with a safety timeout. */
export class RingTracker {
    private timer: unknown;
    private ringing = false;

    constructor(
        private readonly onChange: (ringing: boolean) => void,
        private readonly timers: TrackerTimers = realTimers,
        private readonly maxRingMs = MAX_RING_MS,
    ) {}

    /** True while the station is ringing. */
    get isRinging(): boolean {
        return this.ringing;
    }

    /** Sets the ring state (from an alarm or a call-status poll). */
    set(ringing: boolean): void {
        if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
        this.timer = ringing ? this.timers.setTimeout(() => this.set(false), this.maxRingMs) : undefined;
        if (ringing === this.ringing) return;
        this.ringing = ringing;
        this.onChange(ringing);
    }
}

/** Inside the replay window, events older than this (by the device's clock) are replays. */
export const STALE_EVENT_MS = 30_000;
/**
 * How long after arming the station may still be replaying. Measured on the KV9503: the
 * replayed events arrived from 1.7 s to 11.4 s after arming.
 */
export const REPLAY_WINDOW_MS = 15_000;

/** Parses the "+02:00" / "Z" suffix of an ISO time into minutes east of UTC. */
function utcOffsetMinutes(iso: string): number | undefined {
    const match = /(Z|[+-]\d{2}:?\d{2})$/.exec(iso.trim());
    if (!match) return undefined;
    if (match[1] === 'Z') return 0;
    const sign = match[1].startsWith('-') ? -1 : 1;
    const digits = match[1].replace(/[+:-]/g, '');
    return sign * (parseInt(digits.slice(0, 2), 10) * 60 + parseInt(digits.slice(2), 10));
}

/** What to do with one decoded event. */
export type ReplayVerdict = 'accept' | 'replayed' | 'suppressed';

/**
 * Keeps replayed history from acting as live events.
 *
 * Observed on the KV9503 (firmware V2.3.13): right after the alarm channel is armed the
 * station replays recent events it could not deliver earlier, newest first and about a
 * second apart, even with "no backlog" requested. Acting on those would ring the
 * doorbell or flip the lock for something that happened minutes ago.
 *
 * The guard only judges events during a short window that starts when arming completes
 * (open()). Outside
 * the window every event is live, so a later clock change (DST fall-back, an NTP jump)
 * can never drop real events. Inside the window:
 * - with a device clock reading (setDeviceClock), events more than 30 s old are replays.
 *   The last good reading is kept as an offset to the host clock until a new read
 *   succeeds, so a failed re-read after a reconnect does not lose it;
 * - without any good reading yet, every timestamped event is dropped, since a wrong time
 *   zone guess would otherwise let replays through;
 * - events without a timestamp (V30 motion) are dropped, because they cannot be told apart.
 */
export class ReplayGuard {
    private openedAt: number | undefined;
    private clockOffsetMs = 0;
    private utcOffsetMin: number | undefined;

    constructor(
        private readonly now: () => number = Date.now,
        private readonly windowMs = REPLAY_WINDOW_MS,
    ) {}

    /** Starts a replay window. Call when arming has completed; the clock reading is kept. */
    open(): void {
        this.openedAt = this.now();
    }

    /** True once a device clock reading has succeeded. */
    get hasClock(): boolean {
        return this.utcOffsetMin !== undefined;
    }

    /** True while the window after the last open() is running. */
    get inWindow(): boolean {
        return this.openedAt !== undefined && this.now() - this.openedAt < this.windowMs;
    }

    /**
     * Records the device clock from /ISAPI/System/time localTime, e.g.
     * "2026-11-23T18:51:00+02:00". A missing or unreadable value keeps the last good
     * reading. Returns true if the reading was used.
     */
    setDeviceClock(localTime: string | undefined): boolean {
        const parsed = localTime ? Date.parse(localTime) : NaN;
        const offset = localTime ? utcOffsetMinutes(localTime) : undefined;
        if (Number.isNaN(parsed) || offset === undefined) return false;
        this.utcOffsetMin = offset;
        this.clockOffsetMs = parsed - this.now();
        return true;
    }

    /** Age of an event in ms by the device clock, or undefined without a clock reading. */
    ageMs(time: DeviceTime): number | undefined {
        if (this.utcOffsetMin === undefined) return undefined;
        const eventUtc =
            Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second) -
            this.utcOffsetMin * 60_000;
        return this.now() + this.clockOffsetMs - eventUtc;
    }

    /** Decides whether an event is live. */
    check(time: DeviceTime | undefined): ReplayVerdict {
        if (!this.inWindow) return 'accept';
        if (!time || time.year < 2000) return 'suppressed';
        const age = this.ageMs(time);
        if (age === undefined) return 'suppressed';
        return age > STALE_EVENT_MS ? 'replayed' : 'accept';
    }
}
