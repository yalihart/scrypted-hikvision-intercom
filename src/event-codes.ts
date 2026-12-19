/**
 * Access-control event codes and their meaning. Carried over unchanged from the
 * @vityevato/hikvision-doorbell fork: the SDK's COMM_ALARM_ACS uses the same
 * major/minor numbers as ISAPI (MINOR_LOCK_OPEN 0x15 = '5,21', and so on).
 */

export enum HikvisionDoorbellEvent {
    Motion,
    CaseTamperAlert,
    TalkInvite,
    TalkHangup,
    TalkOnCall,
    Unlock,
    Lock,
    DoorOpened,
    DoorClosed,
    DoorAbnormalOpened,
    AccessDenied,
}

/**
 * Access-control event codes ("major,minor") mapped to doorbell events.
 * '1,3' is the motion code Hikvision door stations normally report.
 */
export const EventCodeMap = new Map<string, HikvisionDoorbellEvent>([
    ['5,25', HikvisionDoorbellEvent.DoorOpened],
    ['5,26', HikvisionDoorbellEvent.DoorClosed],
    ['5,92', HikvisionDoorbellEvent.DoorAbnormalOpened],
    ['1,3', HikvisionDoorbellEvent.Motion],
    ['1,1028', HikvisionDoorbellEvent.CaseTamperAlert],
    ['5,21', HikvisionDoorbellEvent.Unlock],
    ['5,9', HikvisionDoorbellEvent.AccessDenied],
    ['5,22', HikvisionDoorbellEvent.Lock],
]);

/**
 * Opt-in handling of the generic access-control event 0,0. Some outdoor stations
 * (for example the DS-KV9503-WBE1) push their motion detection on alertStream as
 * AccessControllerEvent major 0 / minor 0 instead of 1,3. Other devices may use 0,0
 * for something else, so this is off unless the user turns it on.
 */
export const GENERIC_MOTION_SETTING_KEY = 'genericAcsEventAsMotion';
export const GENERIC_MOTION_SETTING_TITLE = 'Treat generic event (0,0) as motion';
export const GENERIC_MOTION_DEVICE_NAME_KEY = 'genericAcsEventDeviceName';
export const GENERIC_MOTION_DEVICE_NAME_TITLE = 'Generic event (0,0) device name';

export interface AcsEventContext {
    /** Value of the "Treat generic event (0,0) as motion" setting. */
    genericAsMotion?: boolean;
    /** Only accept 0,0 from this device name (case-insensitive). Empty accepts any device. */
    genericDeviceName?: string;
    /** currentEvent flag from the inline alertStream push, if present. */
    currentEvent?: boolean;
    /** deviceName from the inline alertStream push, if present. */
    deviceName?: string;
}

/** Reads the generic-motion settings from the doorbell's storage. */
export function genericMotionSettings(
    storage: { getItem(key: string): string | null } | undefined,
): Pick<AcsEventContext, 'genericAsMotion' | 'genericDeviceName'> {
    const enabled = storage?.getItem(GENERIC_MOTION_SETTING_KEY);
    return {
        genericAsMotion: enabled === 'true',
        genericDeviceName: (storage?.getItem(GENERIC_MOTION_DEVICE_NAME_KEY) || '').trim(),
    };
}

function isGeneric(major: number, minor: number): boolean {
    return major === 0 && minor === 0;
}

/** Why an enabled generic event was still not treated as motion, or undefined if it was. */
function genericRejection(ctx: AcsEventContext): string | undefined {
    if (ctx.currentEvent !== true) {
        return 'it is not marked currentEvent';
    }
    const want = (ctx.genericDeviceName || '').trim().toLowerCase();
    if (want && (ctx.deviceName || '').trim().toLowerCase() !== want) {
        return `it came from device "${ctx.deviceName ?? ''}", not "${ctx.genericDeviceName}"`;
    }
    return undefined;
}

/** Returns the doorbell event for an access-control code pair, or undefined if unknown or not accepted. */
export function classifyAcsEvent(
    major: number,
    minor: number,
    ctx: AcsEventContext = {},
): HikvisionDoorbellEvent | undefined {
    if (isGeneric(major, minor)) {
        return ctx.genericAsMotion && !genericRejection(ctx) ? HikvisionDoorbellEvent.Motion : undefined;
    }
    return EventCodeMap.get(`${major},${minor}`);
}

export interface AcsEventDescription {
    event?: HikvisionDoorbellEvent;
    doorNo: string;
    message: string;
}

/** Classifies an access-control event and builds the console line for it. */
export function describeAcsEvent(
    major: number,
    minor: number,
    doorNo?: number,
    ctx: AcsEventContext = {},
): AcsEventDescription {
    const eventKey = `${major},${minor}`;
    const event = classifyAcsEvent(major, minor, ctx);
    const door = doorNo ? doorNo.toString() : '1';
    if (event !== undefined) {
        return {
            event,
            doorNo: door,
            message: `ACS event: ${HikvisionDoorbellEvent[event]} (${eventKey}) door=${door}`,
        };
    }
    if (isGeneric(major, minor)) {
        if (!ctx.genericAsMotion) {
            return {
                doorNo: door,
                message: `Unknown ACS event: major=0, minor=0. If this happens when someone walks past, turn on "${GENERIC_MOTION_SETTING_TITLE}" in this doorbell's Motion settings.`,
            };
        }
        return { doorNo: door, message: `Ignoring generic ACS event 0,0: ${genericRejection(ctx)}` };
    }
    return { doorNo: door, message: `Unknown ACS event: major=${major}, minor=${minor}` };
}
