/**
 * Doorbell settings: storage keys, typed reading, and the settings UI.
 *
 * Keys shared with @vityevato/hikvision-doorbell keep the same names (ip, username,
 * motionTimeout, ...) so the import in migration.ts is a straight copy.
 */

import type { Setting } from '@scrypted/sdk';
import {
    GENERIC_MOTION_DEVICE_NAME_KEY,
    GENERIC_MOTION_DEVICE_NAME_TITLE,
    GENERIC_MOTION_SETTING_KEY,
    GENERIC_MOTION_SETTING_TITLE,
} from './event-codes';
import { DEFAULT_EVENT_LOG_SIZE, MAX_EVENT_LOG_SIZE } from './event-log';
import { csvList } from './local-api/http-guards';
import { ISAPI_TRANSPORT_CHOICES, ISAPI_TRANSPORT_SDK, type IsapiTransportChoice } from './isapi-transport';
import {
    DEFAULT_HANGUP_ATTEMPTS,
    DEFAULT_HANGUP_CALL_TIMEOUT_MS,
    DEFAULT_HANGUP_DEADLINE_MS,
    DEFAULT_HANGUP_ORDER,
    DEFAULT_HANGUP_SIP_TIMEOUT_MS,
    DEFAULT_HANGUP_VERIFY_POLL_MS,
    DEFAULT_HANGUP_VERIFY_TIMEOUT_MS,
    parseHangupOrder,
    type HangupMethod,
} from './call-hangup';
import { DEFAULT_API_PORT } from './local-api/server';
import {
    SIP_CODEC_CHOICES,
    SIP_PTIME_CHOICES,
    parseSipCodec,
    parseSipPtimeMs,
    type SipCodec,
    type SipPtimeMs,
} from './sip/media-options';
import {
    DEFAULT_BIND_PORT,
    DEFAULT_INDOOR_NUMBER,
    DEFAULT_REFRESH_SEC,
    DEFAULT_REGISTRAR_PORT,
    type IndoorSipConfig,
    type RegisterState,
} from './sip/types';

/** Storage keys of the doorbell device. */
export const SettingKey = {
    Ip: 'ip',
    Username: 'username',
    Password: 'password',
    SdkPort: 'sdkPort',
    RtspPort: 'rtspPort',
    Channel: 'rtspChannel',
    MotionTimeout: 'motionTimeout',
    MotionPings: 'motionPings',
    GenericMotion: GENERIC_MOTION_SETTING_KEY,
    GenericMotionDevice: GENERIC_MOTION_DEVICE_NAME_KEY,
    RingSource: 'ringSource',
    AnswerOnTalk: 'answerOnTalk',
    AnswerMode: 'answerMode',
    SipAnswerTrigger: 'sipAnswerTrigger',
    CallAudioPath: 'callAudioPath',
    SipCodec: 'sipCodec',
    SipPtimeMs: 'sipPtimeMs',
    SipRtcpEnabled: 'sipRtcpEnabled',
    SipLearnSource: 'sipLearnSource',
    HangupAfterViewClosedSec: 'hangupAfterViewClosedSec',
    MaxCallLengthSec: 'maxCallLengthSec',
    ReleaseCallByState: 'doorOpenReleaseCallByState',
    ProvidedDevices: 'providedDevices',
    LockCount: 'lockCount',
    Debug: 'debug',
    /** JSON map of door number → auto re-lock delay, carried from an import until the lock exists. */
    ImportedLockDelays: 'importedLockDelays',
    IndoorEnabled: 'indoorEnabled',
    IndoorNumber: 'indoorNumber',
    IndoorPassword: 'indoorPassword',
    IndoorBindAddress: 'indoorBindAddress',
    IndoorBindPort: 'indoorBindPort',
    IndoorContactAddress: 'indoorContactAddress',
    IndoorRegistrarPort: 'indoorRegistrarPort',
    IndoorRefreshSec: 'indoorRefreshSec',
    IsapiTransport: 'isapiTransport',
    IsapiHttpPort: 'isapiHttpPort',
    IsapiAllowBasicHttp: 'isapiAllowBasicHttp',
    LocalApiEnabled: 'localApiEnabled',
    LocalApiExpose: 'localApiExpose',
    SettingsMigrated: 'settingsMigrated',
    /** @deprecated Kept so a stored LAN bind migrates to Expose API to local network. */
    LocalApiBindAddress: 'localApiBindAddress',
    LocalApiPort: 'localApiPort',
    LocalApiAllowLoopback: 'localApiAllowLoopback',
    LocalApiAllowedHosts: 'localApiAllowedHosts',
    LocalApiCorsOrigins: 'localApiCorsOrigins',
    LocalApiTlsEnabled: 'localApiTlsEnabled',
    LocalApiTlsCertPath: 'localApiTlsCertPath',
    LocalApiTlsKeyPath: 'localApiTlsKeyPath',
    LocalApiWebRtcPortMin: 'localApiWebRtcPortMin',
    LocalApiWebRtcPortMax: 'localApiWebRtcPortMax',
    EventLogSize: 'eventLogSize',
    EventLogPersist: 'eventLogPersist',
    PublishAccessEvents: 'publishAccessEvents',
    HangupOrder: 'hangupOrder',
    HangupSipTimeoutMs: 'hangupSipTimeoutMs',
    HangupVerifyTimeoutMs: 'hangupVerifyTimeoutMs',
    HangupVerifyPollMs: 'hangupVerifyPollMs',
    HangupAttempts: 'hangupAttempts',
    HangupDeadlineMs: 'hangupDeadlineMs',
    HangupCallTimeoutMs: 'hangupCallTimeoutMs',
} as const;

export const PROVIDED_DEVICE_CHOICES = ['Locks', 'Contact Sensors', 'Tamper Alert'] as const;
export type ProvidedDevice = (typeof PROVIDED_DEVICE_CHOICES)[number];

export const RING_SOURCE_ALARM = 'Alarm events';
export const RING_SOURCE_POLL = 'Alarm events + call status polling';
export const RING_SOURCE_SIP = 'Indoor SIP';
export const RING_SOURCE_SIP_AND_SDK = 'Indoor SIP and SDK';
export const RING_SOURCE_CHOICES = [
    RING_SOURCE_ALARM,
    RING_SOURCE_POLL,
    RING_SOURCE_SIP,
    RING_SOURCE_SIP_AND_SDK,
] as const;
export type RingSource = (typeof RING_SOURCE_CHOICES)[number];

export const ANSWER_MODE_OFF = 'Off';
export const ANSWER_MODE_SDK = 'SDK';
export const ANSWER_MODE_SIP = 'Indoor SIP';
export const ANSWER_MODE_CHOICES = [ANSWER_MODE_OFF, ANSWER_MODE_SDK, ANSWER_MODE_SIP] as const;
export type AnswerMode = (typeof ANSWER_MODE_CHOICES)[number];

/** How a HomeKit (or other) client answers a ringing SIP INVITE. HomeKit has no Answer action. */
export const SIP_ANSWER_TRIGGER_TALK = 'Talk button';
export const SIP_ANSWER_TRIGGER_VIEW = 'Open view';
export const SIP_ANSWER_TRIGGER_NEVER = 'Never';
export const SIP_ANSWER_TRIGGER_CHOICES = [
    SIP_ANSWER_TRIGGER_TALK,
    SIP_ANSWER_TRIGGER_VIEW,
    SIP_ANSWER_TRIGGER_NEVER,
] as const;
export type SipAnswerTrigger = (typeof SIP_ANSWER_TRIGGER_CHOICES)[number];

/** How two-way audio is carried once a SIP INVITE has been answered. */
export const CALL_AUDIO_PATH_SDK = 'SDK talk';
export const CALL_AUDIO_PATH_SIP = 'SIP media';
export const CALL_AUDIO_PATH_CHOICES = [CALL_AUDIO_PATH_SDK, CALL_AUDIO_PATH_SIP] as const;
export type CallAudioPath = (typeof CALL_AUDIO_PATH_CHOICES)[number];

/** Seconds to wait after the last camera view/stream closes before hanging up a SIP call. */
export const DEFAULT_HANGUP_AFTER_VIEW_CLOSED_SEC = 3;
/** Seconds after SIP answer to force a hang-up. 0 disables the limit. */
export const DEFAULT_MAX_CALL_LENGTH_SEC = 180;
export const DEFAULT_WEBRTC_PORT_MIN = 40000;
export const DEFAULT_WEBRTC_PORT_MAX = 40099;

/** The doorbell's settings, typed and defaulted. */
export interface DoorbellConfig {
    ip: string;
    username: string;
    password: string;
    sdkPort: number;
    rtspPort: number;
    /** Camera channel; streams are <channel>01 (main) and <channel>02 (sub). */
    channel: number;
    motionTimeoutSeconds: number;
    motionPings: number;
    genericAsMotion: boolean;
    genericDeviceName: string;
    ringSource: RingSource;
    pollCallStatus: boolean;
    sipRing: boolean;
    alarmRing: boolean;
    answerOnTalk: boolean;
    answerMode: AnswerMode;
    sipAnswerTrigger: SipAnswerTrigger;
    callAudioPath: CallAudioPath;
    sipCodec: SipCodec;
    sipPtimeMs: SipPtimeMs;
    sipRtcpEnabled: boolean;
    sipLearnSource: boolean;
    hangupAfterViewClosedSec: number;
    maxCallLengthSec: number;
    releaseCallByState: boolean;
    providedDevices: ProvidedDevice[];
    lockCount: number;
    debug: boolean;
    indoor: IndoorSipConfig;
    isapiTransport: IsapiTransportChoice;
    isapiHttpPort: number;
    isapiAllowBasicHttp: boolean;
    localApiEnabled: boolean;
    /** When true, bind the LAN IPv4 (or 0.0.0.0 if none is found). Off binds 127.0.0.1. */
    localApiExpose: boolean;
    localApiPort: number;
    localApiAllowLoopback: boolean;
    localApiAllowedHosts: string[];
    localApiCorsOrigins: string[];
    localApiTlsEnabled: boolean;
    localApiTlsCertPath: string;
    localApiTlsKeyPath: string;
    localApiWebRtcPortMin: number;
    localApiWebRtcPortMax: number;
    eventLogSize: number;
    eventLogPersist: boolean;
    publishAccessEvents: boolean;
    hangupOrder: HangupMethod[];
    hangupSipTimeoutMs: number;
    hangupVerifyTimeoutMs: number;
    hangupVerifyPollMs: number;
    hangupAttempts: number;
    hangupDeadlineMs: number;
    hangupCallTimeoutMs: number;
}

type ReadableStorage = Pick<Storage, 'getItem'>;

function positiveInt(raw: string | null, fallback: number, max?: number): number {
    const value = parseInt(raw ?? '', 10);
    if (!Number.isInteger(value) || value < 1) return fallback;
    if (max !== undefined && value > max) return max;
    return value;
}

/** Like positiveInt, but 0 is allowed (used to disable max call length, or for a zero grace period). */
function nonNegativeInt(raw: string | null, fallback: number, max?: number): number {
    const value = parseInt(raw ?? '', 10);
    if (!Number.isInteger(value) || value < 0) return fallback;
    if (max !== undefined && value > max) return max;
    return value;
}

function bool(raw: string | null, fallback = false): boolean {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return fallback;
}

/** 0 means use the station's reported door range. */
export const DEFAULT_LOCK_COUNT = 0;
export const MAX_LOCK_COUNT = 16;

/** How many lock (and matching contact) children to create. 0 = auto, 1–16 caps the station range. */
export function parseLockCount(raw: string | null | undefined, fallback = DEFAULT_LOCK_COUNT): number {
    const value = parseInt(String(raw ?? ''), 10);
    if (!Number.isInteger(value) || value < 0) return fallback;
    return Math.min(value, MAX_LOCK_COUNT);
}

/** Parses the providedDevices value, stored as a JSON array (or a single name by older versions). */
export function parseProvidedDevices(raw: string | null): ProvidedDevice[] {
    if (!raw) return [];
    let values: unknown;
    try {
        values = JSON.parse(raw);
    } catch {
        values = [raw];
    }
    const list = Array.isArray(values) ? values : [values];
    return PROVIDED_DEVICE_CHOICES.filter((choice) => list.includes(choice));
}

function parseRingSource(raw: string | null): RingSource {
    if (raw && (RING_SOURCE_CHOICES as readonly string[]).includes(raw)) return raw as RingSource;
    // Polling is the default: the KV9503 has not been seen sending the SDK ring alarm.
    return RING_SOURCE_POLL;
}

function parseAnswerMode(storage: ReadableStorage): AnswerMode {
    const raw = storage.getItem(SettingKey.AnswerMode);
    if (raw && (ANSWER_MODE_CHOICES as readonly string[]).includes(raw)) return raw as AnswerMode;
    // Older installs only had the boolean; keep that behaviour when the mode is unset.
    return storage.getItem(SettingKey.AnswerOnTalk) === 'true' ? ANSWER_MODE_SDK : ANSWER_MODE_OFF;
}

/** Parses the SIP answer trigger; unknown or empty values fall back to Talk button. */
export function parseSipAnswerTrigger(raw: string | null): SipAnswerTrigger {
    if (raw && (SIP_ANSWER_TRIGGER_CHOICES as readonly string[]).includes(raw)) return raw as SipAnswerTrigger;
    return SIP_ANSWER_TRIGGER_TALK;
}

/**
 * Parses the call audio path. A stored value is kept. Unset or unknown
 * values use SIP media on a new install, and SDK talk on an existing
 * install that never saved the setting (the previous default).
 */
export function parseCallAudioPath(raw: string | null, existingInstall = false): CallAudioPath {
    if (raw && (CALL_AUDIO_PATH_CHOICES as readonly string[]).includes(raw)) return raw as CallAudioPath;
    return existingInstall ? CALL_AUDIO_PATH_SDK : CALL_AUDIO_PATH_SIP;
}

function parseIsapiTransport(raw: string | null): IsapiTransportChoice {
    if (raw && (ISAPI_TRANSPORT_CHOICES as readonly string[]).includes(raw)) return raw as IsapiTransportChoice;
    return ISAPI_TRANSPORT_SDK;
}

/**
 * True when a stored bind address means "this host only": empty, auto,
 * or a loopback name/address. Any other value (a LAN IP, 0.0.0.0) is a
 * previous explicit LAN bind.
 */
export function isLoopbackApiBind(raw: string | null | undefined): boolean {
    const trimmed = (raw ?? '').trim().toLowerCase();
    return !trimmed || trimmed === 'auto' || isExplicitLoopbackApiBind(trimmed);
}

/** True when a host is in 127.0.0.0/8 (dotted quad). */
export function isLoopbackIpv4(host: string): boolean {
    const parts = host.split('.');
    if (parts.length !== 4 || parts[0] !== '127') return false;
    return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/**
 * True when the stored bind was an explicit loopback, not empty or auto.
 * Covers 127.0.0.0/8, ::1, localhost, localhost.localdomain and ip6-localhost.
 */
export function isExplicitLoopbackApiBind(raw: string | null | undefined): boolean {
    let host = (raw ?? '').trim().toLowerCase();
    if (!host) return false;
    if (host.endsWith('.')) host = host.slice(0, -1);
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const mapped = /^::ffff:(127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
    if (mapped && isLoopbackIpv4(mapped[1])) return true;
    if (isLoopbackIpv4(host)) return true;
    if (host === 'localhost' || host === 'localhost.localdomain' || host === 'ip6-localhost') return true;
    return host.endsWith('.localhost') || host.endsWith('.localhost.localdomain');
}

/** A concrete, non-loopback IPv4 suitable as a stored LAN bind or Contact. */
export function usableStoredLanIpv4(raw: string | null | undefined): string | undefined {
    const trimmed = (raw ?? '').trim();
    if (!trimmed || trimmed === '0.0.0.0' || trimmed.toLowerCase() === 'auto') return undefined;
    if (isExplicitLoopbackApiBind(trimmed)) return undefined;
    const parts = trimmed.split('.');
    if (parts.length !== 4) return undefined;
    if (!parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return undefined;
    return trimmed;
}

/**
 * Reads the expose toggle. An explicit true/false wins. A leftover
 * non-loopback localApiBindAddress (for example 192.168.1.50) migrates to
 * on; an explicit loopback bind migrates to off. Empty or auto keeps
 * the previous LAN bind on an existing install, and is off only for a
 * truly new install.
 */
export function parseLocalApiExpose(
    exposeRaw: string | null,
    bindRaw: string | null = null,
    existingInstall = false,
): boolean {
    if (exposeRaw === 'true') return true;
    if (exposeRaw === 'false') return false;
    if (isExplicitLoopbackApiBind(bindRaw)) return false;
    const trimmed = (bindRaw ?? '').trim();
    if (trimmed && trimmed.toLowerCase() !== 'auto') return true;
    return existingInstall;
}

/** Written once so a later save on a new device does not look like a pre-upgrade install. */
export const SETTINGS_MIGRATED_VALUE = '1';

/**
 * Keys that, if present, mean this doorbell existed before the SIP-media
 * and API-expose default changes. The new settings themselves are
 * excluded so a single new-install save does not flip the other defaults.
 */
const EXISTING_INSTALL_KEYS: readonly string[] = Object.values(SettingKey).filter(
    (key) =>
        key !== SettingKey.SettingsMigrated &&
        key !== SettingKey.LocalApiExpose &&
        key !== SettingKey.SipCodec &&
        key !== SettingKey.SipPtimeMs &&
        key !== SettingKey.SipRtcpEnabled &&
        key !== SettingKey.SipLearnSource &&
        key !== SettingKey.LockCount &&
        key !== SettingKey.CallAudioPath,
);

export function isExistingDoorbellStorage(storage: ReadableStorage): boolean {
    return EXISTING_INSTALL_KEYS.some((key) => {
        const value = storage.getItem(key);
        return value != null && value !== '';
    });
}

/** True until migrateDoorbellDefaults has classified the device, if it already had settings. */
export function usesLegacyDefaults(storage: ReadableStorage): boolean {
    if (storage.getItem(SettingKey.SettingsMigrated) === SETTINGS_MIGRATED_VALUE) return false;
    return isExistingDoorbellStorage(storage);
}

/**
 * Classifies a device once. Existing installs (any prior storage) get the
 * previous defaults written for unset call-audio and expose settings so
 * later reads stay stable. New, empty storage only gets the marker, so
 * unset values keep the new defaults (SIP media, expose off).
 */
export function migrateDoorbellDefaults(storage: Pick<Storage, 'getItem' | 'setItem'>): void {
    if (storage.getItem(SettingKey.SettingsMigrated) === SETTINGS_MIGRATED_VALUE) return;
    if (isExistingDoorbellStorage(storage)) {
        const callAudio = storage.getItem(SettingKey.CallAudioPath);
        if (!callAudio) storage.setItem(SettingKey.CallAudioPath, CALL_AUDIO_PATH_SDK);
        if (storage.getItem(SettingKey.LocalApiExpose) == null || storage.getItem(SettingKey.LocalApiExpose) === '') {
            const expose = parseLocalApiExpose(null, storage.getItem(SettingKey.LocalApiBindAddress), true);
            storage.setItem(SettingKey.LocalApiExpose, expose ? 'true' : 'false');
        }
    }
    storage.setItem(SettingKey.SettingsMigrated, SETTINGS_MIGRATED_VALUE);
}

/**
 * Values written when *Add device* creates a doorbell. A plain new device
 * is stamped as already migrated with the new-install defaults (SIP media,
 * expose off) so later writing ip/username/password cannot be mistaken for
 * an upgrade. An import is left unstamped so migrateDoorbellDefaults can
 * apply the previous defaults for unset keys.
 */
export function createdDeviceStorageValues(values: Record<string, string>, imported: boolean): Record<string, string> {
    if (imported) return { ...values };
    return {
        ...values,
        [SettingKey.SettingsMigrated]: SETTINGS_MIGRATED_VALUE,
        [SettingKey.CallAudioPath]: values[SettingKey.CallAudioPath] || CALL_AUDIO_PATH_SIP,
        [SettingKey.LocalApiExpose]: values[SettingKey.LocalApiExpose] || 'false',
    };
}

/** Writes created-device values. The migration marker is stored first on a new device. */
export function applyCreatedDeviceStorage(
    storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
    values: Record<string, string>,
    imported: boolean,
): void {
    if (imported) {
        storage.removeItem(SettingKey.SettingsMigrated);
        for (const [key, value] of Object.entries(values)) storage.setItem(key, value);
        return;
    }
    const stamped = createdDeviceStorageValues(values, false);
    storage.setItem(SettingKey.SettingsMigrated, SETTINGS_MIGRATED_VALUE);
    for (const [key, value] of Object.entries(stamped)) storage.setItem(key, value);
}

/** Reads the doorbell's configuration from storage. */
export function readDoorbellConfig(storage: ReadableStorage): DoorbellConfig {
    const get = (key: string) => storage.getItem(key);
    const existing = usesLegacyDefaults(storage);
    const ringSource = parseRingSource(get(SettingKey.RingSource));
    const answerMode = parseAnswerMode(storage);
    const indoorNumber = (get(SettingKey.IndoorNumber) ?? DEFAULT_INDOOR_NUMBER).trim() || DEFAULT_INDOOR_NUMBER;
    return {
        ip: (get(SettingKey.Ip) ?? '').trim(),
        username: get(SettingKey.Username) ?? '',
        password: get(SettingKey.Password) ?? '',
        sdkPort: positiveInt(get(SettingKey.SdkPort), 8000, 65535),
        rtspPort: positiveInt(get(SettingKey.RtspPort), 554, 65535),
        channel: positiveInt(get(SettingKey.Channel), 1),
        motionTimeoutSeconds: positiveInt(get(SettingKey.MotionTimeout), 10),
        motionPings: positiveInt(get(SettingKey.MotionPings), 1),
        genericAsMotion: get(SettingKey.GenericMotion) === 'true',
        genericDeviceName: (get(SettingKey.GenericMotionDevice) ?? '').trim(),
        ringSource,
        pollCallStatus: ringSource === RING_SOURCE_POLL || ringSource === RING_SOURCE_SIP_AND_SDK,
        sipRing: ringSource === RING_SOURCE_SIP || ringSource === RING_SOURCE_SIP_AND_SDK,
        alarmRing: ringSource !== RING_SOURCE_SIP,
        answerOnTalk: answerMode !== ANSWER_MODE_OFF,
        answerMode,
        sipAnswerTrigger: parseSipAnswerTrigger(get(SettingKey.SipAnswerTrigger)),
        callAudioPath: parseCallAudioPath(get(SettingKey.CallAudioPath), existing),
        sipCodec: parseSipCodec(get(SettingKey.SipCodec)),
        sipPtimeMs: parseSipPtimeMs(get(SettingKey.SipPtimeMs)),
        sipRtcpEnabled: bool(get(SettingKey.SipRtcpEnabled), true),
        sipLearnSource: bool(get(SettingKey.SipLearnSource), true),
        hangupAfterViewClosedSec: nonNegativeInt(
            get(SettingKey.HangupAfterViewClosedSec),
            DEFAULT_HANGUP_AFTER_VIEW_CLOSED_SEC,
            3600,
        ),
        maxCallLengthSec: nonNegativeInt(get(SettingKey.MaxCallLengthSec), DEFAULT_MAX_CALL_LENGTH_SEC, 3600),
        releaseCallByState: get(SettingKey.ReleaseCallByState) === 'true',
        providedDevices: parseProvidedDevices(get(SettingKey.ProvidedDevices)),
        lockCount: parseLockCount(get(SettingKey.LockCount)),
        debug: get(SettingKey.Debug) === 'true',
        indoor: {
            enabled: get(SettingKey.IndoorEnabled) === 'true',
            number: indoorNumber,
            password: get(SettingKey.IndoorPassword) ?? '',
            bindAddress: (get(SettingKey.IndoorBindAddress) ?? '0.0.0.0').trim() || '0.0.0.0',
            bindPort: positiveInt(get(SettingKey.IndoorBindPort), DEFAULT_BIND_PORT, 65535),
            contactAddress: (get(SettingKey.IndoorContactAddress) ?? '').trim(),
            registrarHost: (get(SettingKey.Ip) ?? '').trim(),
            registrarPort: positiveInt(get(SettingKey.IndoorRegistrarPort), DEFAULT_REGISTRAR_PORT, 65535),
            expiresSec: 600,
            refreshSec: positiveInt(get(SettingKey.IndoorRefreshSec), DEFAULT_REFRESH_SEC),
            displayName: 'Scrypted',
            userAgent: 'eXosip/3.6.0',
            regDevName: 'Scrypted',
            regDevSerial: 'Q12345678',
            regDevMac: '00:0c:29:12:12:12',
        },
        isapiTransport: parseIsapiTransport(get(SettingKey.IsapiTransport)),
        isapiHttpPort: positiveInt(get(SettingKey.IsapiHttpPort), 80, 65535),
        isapiAllowBasicHttp: get(SettingKey.IsapiAllowBasicHttp) === 'true',
        // Off by default. Expose off (default) binds 127.0.0.1; a stored non-loopback bind migrates to expose on.
        localApiEnabled: bool(get(SettingKey.LocalApiEnabled), false),
        localApiExpose: parseLocalApiExpose(
            get(SettingKey.LocalApiExpose),
            get(SettingKey.LocalApiBindAddress),
            existing,
        ),
        localApiPort: positiveInt(get(SettingKey.LocalApiPort), DEFAULT_API_PORT, 65535),
        localApiAllowLoopback: get(SettingKey.LocalApiAllowLoopback) === 'true',
        localApiAllowedHosts: csvList(get(SettingKey.LocalApiAllowedHosts)),
        localApiCorsOrigins: csvList(get(SettingKey.LocalApiCorsOrigins)),
        localApiTlsEnabled: get(SettingKey.LocalApiTlsEnabled) === 'true',
        localApiTlsCertPath: (get(SettingKey.LocalApiTlsCertPath) ?? '').trim(),
        localApiTlsKeyPath: (get(SettingKey.LocalApiTlsKeyPath) ?? '').trim(),
        localApiWebRtcPortMin: positiveInt(get(SettingKey.LocalApiWebRtcPortMin), DEFAULT_WEBRTC_PORT_MIN, 65535),
        localApiWebRtcPortMax: positiveInt(get(SettingKey.LocalApiWebRtcPortMax), DEFAULT_WEBRTC_PORT_MAX, 65535),
        eventLogSize: positiveInt(get(SettingKey.EventLogSize), DEFAULT_EVENT_LOG_SIZE, MAX_EVENT_LOG_SIZE),
        eventLogPersist: get(SettingKey.EventLogPersist) === 'true',
        publishAccessEvents: bool(get(SettingKey.PublishAccessEvents), true),
        hangupOrder: parseHangupOrder(get(SettingKey.HangupOrder)),
        hangupSipTimeoutMs: positiveInt(get(SettingKey.HangupSipTimeoutMs), DEFAULT_HANGUP_SIP_TIMEOUT_MS, 30_000),
        hangupVerifyTimeoutMs: positiveInt(
            get(SettingKey.HangupVerifyTimeoutMs),
            DEFAULT_HANGUP_VERIFY_TIMEOUT_MS,
            30_000,
        ),
        hangupVerifyPollMs: positiveInt(get(SettingKey.HangupVerifyPollMs), DEFAULT_HANGUP_VERIFY_POLL_MS, 5_000),
        hangupAttempts: positiveInt(get(SettingKey.HangupAttempts), DEFAULT_HANGUP_ATTEMPTS, 5),
        hangupDeadlineMs: positiveInt(get(SettingKey.HangupDeadlineMs), DEFAULT_HANGUP_DEADLINE_MS, 60_000),
        hangupCallTimeoutMs: positiveInt(get(SettingKey.HangupCallTimeoutMs), DEFAULT_HANGUP_CALL_TIMEOUT_MS, 30_000),
    };
}

/** Keys whose change requires logging in again. */
export const LOGIN_KEYS: readonly string[] = [
    SettingKey.Ip,
    SettingKey.Username,
    SettingKey.Password,
    SettingKey.SdkPort,
];

/** Keys whose change restarts the indoor SIP UA. */
export const INDOOR_KEYS: readonly string[] = [
    SettingKey.IndoorEnabled,
    SettingKey.IndoorNumber,
    SettingKey.IndoorPassword,
    SettingKey.IndoorBindAddress,
    SettingKey.IndoorBindPort,
    SettingKey.IndoorContactAddress,
    SettingKey.IndoorRegistrarPort,
    SettingKey.IndoorRefreshSec,
    SettingKey.Ip,
];

/** Keys whose change restarts the local HTTP API. */
export const LOCAL_API_KEYS: readonly string[] = [
    SettingKey.LocalApiEnabled,
    SettingKey.LocalApiExpose,
    SettingKey.LocalApiPort,
    SettingKey.LocalApiAllowLoopback,
    SettingKey.LocalApiAllowedHosts,
    SettingKey.LocalApiCorsOrigins,
    SettingKey.LocalApiTlsEnabled,
    SettingKey.LocalApiTlsCertPath,
    SettingKey.LocalApiTlsKeyPath,
    SettingKey.LocalApiWebRtcPortMin,
    SettingKey.LocalApiWebRtcPortMax,
    SettingKey.IndoorContactAddress,
];

/** Keys whose change rebuilds the ISAPI transport. */
export const ISAPI_TRANSPORT_KEYS: readonly string[] = [
    SettingKey.IsapiTransport,
    SettingKey.IsapiHttpPort,
    SettingKey.IsapiAllowBasicHttp,
    SettingKey.Ip,
    SettingKey.Username,
    SettingKey.Password,
];

/** Read-only status lines shown at the top of the settings page. */
export interface StatusLines {
    sdk: string;
    connection: string;
    indoor?: string;
    localApi?: string;
    localApiTlsFingerprint?: string;
    indoorState?: RegisterState;
}

/** Builds the doorbell's settings UI. Door and indoor passwords are never sent back to the UI. */
export function doorbellSettings(config: DoorbellConfig, status: StatusLines): Setting[] {
    return [
        { group: 'Status', key: 'status.sdk', title: 'Hikvision SDK', value: status.sdk, readonly: true },
        { group: 'Status', key: 'status.connection', title: 'Connection', value: status.connection, readonly: true },
        {
            group: 'Status',
            key: 'status.indoor',
            title: 'Indoor SIP',
            value: status.indoor ?? (config.indoor.enabled ? 'Starting…' : 'Off'),
            readonly: true,
        },
        {
            group: 'Status',
            key: 'status.localApi',
            title: 'Local API',
            value:
                status.localApi ??
                (config.localApiEnabled
                    ? `Starting on ${config.localApiExpose ? 'the local network' : 'this host only'}:${config.localApiPort}`
                    : 'Off'),
            readonly: true,
        },

        { group: 'Connection', key: SettingKey.Ip, title: 'IP address', placeholder: '192.168.1.64', value: config.ip },
        { group: 'Connection', key: SettingKey.Username, title: 'Username', value: config.username },
        {
            group: 'Connection',
            key: SettingKey.Password,
            title: 'Password',
            type: 'password',
            // Scrypted shows a placeholder for set passwords; we never echo the stored value.
            value: config.password ? '********' : '',
        },
        {
            group: 'Connection',
            subgroup: 'Advanced',
            key: SettingKey.SdkPort,
            title: 'SDK port',
            description: 'The Hikvision device network SDK port (server port). Default 8000.',
            type: 'number',
            value: config.sdkPort,
        },
        {
            group: 'Connection',
            subgroup: 'Advanced',
            key: SettingKey.RtspPort,
            title: 'RTSP port',
            type: 'number',
            value: config.rtspPort,
        },
        {
            group: 'Connection',
            subgroup: 'Advanced',
            key: SettingKey.Channel,
            title: 'Camera channel',
            description: 'Video streams are <channel>01 (main) and <channel>02 (sub). Default 1.',
            type: 'number',
            value: config.channel,
        },
        {
            group: 'Connection',
            subgroup: 'Advanced',
            key: SettingKey.IsapiTransport,
            title: 'ISAPI transport',
            description:
                'SDK tunnel (the default) uses the existing SDK login. HTTP talks to the doorbell directly. SDK with HTTP fallback uses HTTP only when the SDK call itself fails, not when the doorbell returns an ISAPI error.',
            choices: [...ISAPI_TRANSPORT_CHOICES],
            value: config.isapiTransport,
        },
        {
            group: 'Connection',
            subgroup: 'Advanced',
            key: SettingKey.IsapiHttpPort,
            title: 'ISAPI HTTP port',
            description: 'Used when the ISAPI transport is HTTP or the SDK fallback. Default 80.',
            type: 'number',
            value: config.isapiHttpPort,
        },
        {
            group: 'Connection',
            subgroup: 'Advanced',
            key: SettingKey.IsapiAllowBasicHttp,
            title: 'Allow HTTP Basic for ISAPI',
            description:
                'Off by default. The HTTP ISAPI transport uses Digest only. Enable only if a device offers no Digest and you accept sending the admin password over cleartext HTTP.',
            type: 'boolean',
            value: config.isapiAllowBasicHttp,
        },

        {
            group: 'Doorbell',
            key: SettingKey.RingSource,
            title: 'Ring detection',
            description:
                'Alarm events use the SDK alarm channel. Call status polling also asks the station once a second whether it is ringing. Indoor SIP uses a local INVITE (the path proven on the KV9503). Indoor SIP and SDK combine both; a poll of idle does not clear an in-progress SIP ring.',
            choices: [...RING_SOURCE_CHOICES],
            value: config.ringSource,
        },
        {
            group: 'Doorbell',
            key: SettingKey.AnswerMode,
            title: 'Answer when talk starts',
            description:
                'When talk starts during a ring: Off does nothing; SDK sends the station a call-signal answer; Indoor SIP returns 200 OK with SDP and bridges RTP.',
            choices: [...ANSWER_MODE_CHOICES],
            value: config.answerMode,
        },
        {
            group: 'Doorbell',
            key: SettingKey.SipAnswerTrigger,
            title: 'SIP answer trigger',
            description:
                'HomeKit has no Answer button: the notification opens the camera view with a talk button. Talk button (default) answers a ringing SIP INVITE when talk starts. Open view also answers when the camera view opens (silence until talk). Never leaves answering to the local API. The HomeKit camera view always stays on doorbell RTSP.',
            choices: [...SIP_ANSWER_TRIGGER_CHOICES],
            value: config.sipAnswerTrigger,
        },
        {
            group: 'Doorbell',
            key: SettingKey.CallAudioPath,
            title: 'Call audio path',
            description:
                'SIP media (default for new installs) answers with G.711 sendrecv and sends HomeKit Talk as paced RTP from the advertised port (one SSRC for the call, silence when Talk is muted), like an indoor station / Asterisk. SDK talk answers the INVITE with a signaling-only 200 OK (audio a=inactive) and uses NET_DVR_StartVoiceCom; that path fails with error 31 while a SIP dialog holds the voice channel. The HomeKit view stays on doorbell RTSP in both modes. A stored value is kept. An existing install that never saved this setting keeps SDK talk.',
            choices: [...CALL_AUDIO_PATH_CHOICES],
            value: config.callAudioPath,
        },
        {
            group: 'Doorbell',
            key: SettingKey.SipCodec,
            title: 'SIP codec',
            description:
                'G.711 codec advertised in the 200 OK when the offer lists it. PCMU (µ-law, default) is what the KV9503 offers first among the G.711 types and is the proven path. PCMA (A-law) is used only when chosen and present in the offer; otherwise the other G.711 type is selected. OPUS and G.722 are never answered.',
            choices: [...SIP_CODEC_CHOICES],
            value: config.sipCodec,
        },
        {
            group: 'Doorbell',
            key: SettingKey.SipPtimeMs,
            title: 'SIP ptime (ms)',
            description:
                'Packetization time for SIP RTP and the a=ptime line. 20 ms (160 bytes at 8 kHz) is the default and matches the panel. 10, 30, or 40 are accepted; other values fall back to 20.',
            type: 'number',
            choices: [...SIP_PTIME_CHOICES].map(String),
            value: config.sipPtimeMs,
        },
        {
            group: 'Doorbell',
            key: SettingKey.SipRtcpEnabled,
            title: 'SIP RTCP',
            description:
                'Send RTCP sender reports on the RTP port + 1 (RFC 3550). On by default. Turn off only if a panel mis-handles RTCP.',
            type: 'boolean',
            value: config.sipRtcpEnabled,
        },
        {
            group: 'Doorbell',
            key: SettingKey.SipLearnSource,
            title: 'SIP source learning',
            description:
                "When on (default), outbound talk is retargeted to the panel's actual RTP source port if it differs from the offer (symmetric RTP). Inbound packets are still accepted only from the registrar IP. Turn off to always send to the offered port.",
            type: 'boolean',
            value: config.sipLearnSource,
        },
        {
            group: 'Doorbell',
            key: SettingKey.HangupAfterViewClosedSec,
            title: 'Hang up after view closed (s)',
            description:
                'After the last HomeKit (or other) camera view or stream closes, wait this many seconds before hanging up the SIP call. Reopening the view or pressing Talk again within this grace period keeps the call. Because the prebuffer mixin hides stream disconnects, closing the view is inferred from Talk stopping (a stop immediately after a start is ignored). 0 hangs up immediately.',
            type: 'number',
            value: config.hangupAfterViewClosedSec,
        },
        {
            group: 'Doorbell',
            key: SettingKey.MaxCallLengthSec,
            title: 'Max call length (s)',
            description:
                'Hang up an active SIP call after this many seconds. 0 disables the limit. The call also ends if the panel sends CANCEL or BYE, or if the local API hangs up.',
            type: 'number',
            value: config.maxCallLengthSec,
        },
        {
            group: 'Doorbell',
            key: SettingKey.ReleaseCallByState,
            title: 'Release call by state on door open',
            description:
                'When the door is opened during a ring, read the call status and send answer then hangUp (ring) or hangUp (on call), instead of a plain cancel. A SIP dialog is hung up directly.',
            type: 'boolean',
            value: config.releaseCallByState,
        },
        {
            group: 'Doorbell',
            key: SettingKey.ProvidedDevices,
            title: 'Extra devices',
            description:
                'Create a lock, a door contact sensor and/or a tamper alert next to the doorbell. Locks unlock through the SDK, with ISAPI as a fallback. Each lock has its own relay open time and auto re-lock delay.',
            multiple: true,
            choices: [...PROVIDED_DEVICE_CHOICES],
            value: config.providedDevices,
        },
        {
            group: 'Doorbell',
            key: SettingKey.LockCount,
            title: 'Lock count',
            description:
                'How many lock and contact-sensor children to create. 0 (default) uses the door range the station reports. 1–16 caps that range (the station maximum still applies). Changing this updates the child devices; it does not change the doorbell wiring.',
            type: 'number',
            value: config.lockCount,
        },
        {
            group: 'Doorbell',
            key: SettingKey.PublishAccessEvents,
            title: 'Publish access events to Scrypted',
            description:
                'Also emit unlock, door and motion details on the doorbell as Scrypted device events. The local API SSE stream is always available.',
            type: 'boolean',
            value: config.publishAccessEvents,
        },

        {
            group: 'Indoor station',
            key: SettingKey.IndoorEnabled,
            title: 'Emulate indoor station',
            description:
                "Register as the indoor number on the doorbell's private SIP registrar (default port 5065) so a button press can ring this plugin on the LAN, including with no internet.",
            type: 'boolean',
            value: config.indoor.enabled,
        },
        {
            group: 'Indoor station',
            key: SettingKey.IndoorNumber,
            title: 'Indoor number',
            description:
                'The extension this plugin registers as. Default 10010110001 (room 1). The doorbell button must call room 1, not this full number.',
            value: config.indoor.number,
        },
        {
            group: 'Indoor station',
            key: SettingKey.IndoorPassword,
            title: 'Registration password',
            type: 'password',
            description: 'The indoor-station registration password. It is never shown again or written to the console.',
            value: config.indoor.password ? '********' : '',
        },
        {
            group: 'Indoor station',
            subgroup: 'Advanced',
            key: SettingKey.IndoorBindAddress,
            title: 'SIP bind address',
            description:
                'Default 0.0.0.0. When this is a wildcard, the Contact host is detected automatically or taken from the field below.',
            value: config.indoor.bindAddress,
        },
        {
            group: 'Indoor station',
            subgroup: 'Advanced',
            key: SettingKey.IndoorBindPort,
            title: 'SIP bind port',
            type: 'number',
            value: config.indoor.bindPort,
        },
        {
            group: 'Indoor station',
            subgroup: 'Advanced',
            key: SettingKey.IndoorContactAddress,
            title: 'SIP Contact address',
            description:
                'IPv4 advertised in Contact and Via when the bind address is 0.0.0.0. Leave blank to auto-detect.',
            placeholder: '192.168.1.50',
            value: config.indoor.contactAddress,
        },
        {
            group: 'Indoor station',
            subgroup: 'Advanced',
            key: SettingKey.IndoorRegistrarPort,
            title: 'Registrar port',
            description: "The doorbell's indoor SIP port. Default 5065.",
            type: 'number',
            value: config.indoor.registrarPort,
        },
        {
            group: 'Indoor station',
            subgroup: 'Advanced',
            key: SettingKey.IndoorRefreshSec,
            title: 'REGISTER refresh (seconds)',
            type: 'number',
            value: config.indoor.refreshSec,
        },
        {
            group: 'Call hang-up',
            key: SettingKey.HangupOrder,
            title: 'Hang-up order',
            description:
                'Comma-separated methods tried until the call is verified ended: sip (603 Decline while ringing, or BYE after answer), isapi (PUT callSignal hangUp/reject/cancel), sdk (call-control), sip-retransmit. Duplicates are dropped. Default: ' +
                DEFAULT_HANGUP_ORDER.join(', ') +
                '.',
            value: config.hangupOrder.join(','),
        },
        {
            group: 'Call hang-up',
            key: SettingKey.HangupSipTimeoutMs,
            title: 'SIP 200 timeout (ms)',
            description: 'How long to wait for a 200 OK after BYE.',
            type: 'number',
            value: config.hangupSipTimeoutMs,
        },
        {
            group: 'Call hang-up',
            key: SettingKey.HangupVerifyTimeoutMs,
            title: 'Verify timeout (ms)',
            description: 'How long to wait for callStatus idle or a doorbell BYE/CANCEL.',
            type: 'number',
            value: config.hangupVerifyTimeoutMs,
        },
        {
            group: 'Call hang-up',
            key: SettingKey.HangupVerifyPollMs,
            title: 'Verify poll (ms)',
            type: 'number',
            value: config.hangupVerifyPollMs,
        },
        {
            group: 'Call hang-up',
            key: SettingKey.HangupAttempts,
            title: 'Attempts per method',
            description: 'How many times to try each method before moving to the next one.',
            type: 'number',
            value: config.hangupAttempts,
        },

        {
            group: 'Local API',
            key: SettingKey.LocalApiEnabled,
            title: 'Enable local API',
            description: `HTTP/JSON API at /api/v1. Off by default. When enabled, the listener binds 127.0.0.1 unless Expose API to local network is on. Create a named token below; a token is required for every client unless unauthenticated loopback is enabled (read-only).`,
            type: 'boolean',
            value: config.localApiEnabled,
        },
        {
            group: 'Local API',
            key: SettingKey.LocalApiExpose,
            title: 'Expose API to local network',
            description:
                "Off (default for new installs) binds 127.0.0.1 so only this host can connect. On binds the host's LAN IPv4, using the same detection as the SIP Contact address. If no LAN address can be found, the listener binds 0.0.0.0 (every interface) so the API is still reachable; a warning is logged. Token auth is still required. A stored non-loopback bind, or an existing install whose bind was never saved (empty or auto), is treated as on so LAN access is kept. An explicit loopback bind is treated as off.",
            type: 'boolean',
            value: config.localApiExpose,
        },
        {
            group: 'Local API',
            key: SettingKey.LocalApiPort,
            title: 'API port',
            type: 'number',
            value: config.localApiPort,
        },
        {
            group: 'Local API',
            key: SettingKey.LocalApiAllowLoopback,
            title: 'Allow unauthenticated loopback',
            description:
                'If on, clients on 127.0.0.1 and ::1 may call read endpoints without a bearer token. Unlock, answer, reject and hangup still require a token. Off by default. /health never requires a token.',
            type: 'boolean',
            value: config.localApiAllowLoopback,
        },
        {
            group: 'Local API',
            subgroup: 'TLS (HTTPS)',
            key: SettingKey.LocalApiTlsEnabled,
            title: 'Enable TLS (HTTPS)',
            description:
                'Serve the local API over HTTPS on the same port (default 18789) so browsers allow microphone access (getUserMedia) on the LAN. Leave certificate paths blank to auto-generate and persist a self-signed SAN certificate.',
            type: 'boolean',
            value: config.localApiTlsEnabled,
        },
        {
            group: 'Local API',
            subgroup: 'TLS (HTTPS)',
            key: SettingKey.LocalApiTlsCertPath,
            title: 'TLS certificate path (optional)',
            description:
                'Path to a PEM certificate file on the Scrypted host. Leave blank to auto-generate a self-signed SAN certificate.',
            placeholder: '/path/to/cert.pem',
            value: config.localApiTlsCertPath,
        },
        {
            group: 'Local API',
            subgroup: 'TLS (HTTPS)',
            key: SettingKey.LocalApiTlsKeyPath,
            title: 'TLS private key path (optional)',
            description:
                'Path to the matching PEM private key file. Must be set together with the certificate path. Never logged.',
            placeholder: '/path/to/key.pem',
            value: config.localApiTlsKeyPath,
        },
        ...(status.localApiTlsFingerprint
            ? [
                  {
                      group: 'Local API',
                      subgroup: 'TLS (HTTPS)',
                      key: 'status.localApiTlsFingerprint',
                      title: 'TLS certificate SHA-256 fingerprint',
                      description: 'Public SHA-256 fingerprint for pinning in native apps or verifying browser trust.',
                      readonly: true,
                      value: status.localApiTlsFingerprint,
                  },
              ]
            : []),
        {
            group: 'Local API',
            subgroup: 'Advanced',
            key: SettingKey.LocalApiWebRtcPortMin,
            title: 'WebRTC UDP port range (min)',
            description: 'First UDP port used for LAN WebRTC ICE media sockets (default 40000).',
            type: 'number',
            value: config.localApiWebRtcPortMin,
        },
        {
            group: 'Local API',
            subgroup: 'Advanced',
            key: SettingKey.LocalApiWebRtcPortMax,
            title: 'WebRTC UDP port range (max)',
            description: 'Last UDP port used for LAN WebRTC ICE media sockets (default 40099).',
            type: 'number',
            value: config.localApiWebRtcPortMax,
        },
        {
            group: 'Local API',
            subgroup: 'Advanced',
            key: SettingKey.LocalApiAllowedHosts,
            title: 'API allowed Host names',
            description:
                'Comma-separated hostnames accepted in the Host header, in addition to IP literals and localhost. Blocks DNS rebinding.',
            value: config.localApiAllowedHosts.join(', '),
        },
        {
            group: 'Local API',
            subgroup: 'Advanced',
            key: SettingKey.LocalApiCorsOrigins,
            title: 'API CORS origins',
            description:
                'Comma-separated origins allowed for browser CORS. Empty (default) sends no Access-Control-Allow-Origin header.',
            value: config.localApiCorsOrigins.join(', '),
        },
        {
            group: 'Local API',
            subgroup: 'Event log',
            key: SettingKey.EventLogSize,
            title: 'Recent events (in memory)',
            description: `Ring-buffer size for GET /api/v1/events/recent. Default ${DEFAULT_EVENT_LOG_SIZE}, maximum ${MAX_EVENT_LOG_SIZE}.`,
            type: 'number',
            value: config.eventLogSize,
        },
        {
            group: 'Local API',
            subgroup: 'Event log',
            key: SettingKey.EventLogPersist,
            title: 'Persist recent events',
            description: 'Save event metadata (not pictures) in plugin storage so the log survives a reload.',
            type: 'boolean',
            value: config.eventLogPersist,
        },

        {
            group: 'Motion',
            key: SettingKey.MotionTimeout,
            title: 'Motion timeout (seconds)',
            description: 'How long motion stays on after the last motion event.',
            type: 'number',
            value: config.motionTimeoutSeconds,
        },
        {
            group: 'Motion',
            key: SettingKey.MotionPings,
            title: 'Motion events needed',
            description: 'How many motion events within the timeout turn motion on.',
            type: 'number',
            value: config.motionPings,
        },
        {
            group: 'Motion',
            key: SettingKey.GenericMotion,
            title: GENERIC_MOTION_SETTING_TITLE,
            description:
                'Some stations report motion as access-control event 0,0. Turn this on if motion never triggers and the console logs "major=0, minor=0" when someone walks past.',
            type: 'boolean',
            value: config.genericAsMotion,
        },
        {
            group: 'Motion',
            key: SettingKey.GenericMotionDevice,
            title: GENERIC_MOTION_DEVICE_NAME_TITLE,
            description: 'Optional: only use event 0,0 from this device name. Blank accepts any.',
            placeholder: 'Any device',
            value: config.genericDeviceName,
        },

        {
            group: 'Advanced',
            key: SettingKey.Debug,
            title: 'Debug logging',
            description:
                'Log every decoded SDK alarm to the console, and indoor SIP datagrams (passwords already redacted).',
            type: 'boolean',
            value: config.debug,
        },
    ];
}

/** True if a password value from the UI is the placeholder we sent, meaning "unchanged". */
export function isPasswordPlaceholder(value: unknown): boolean {
    return value === '********';
}

/** Converts a value from putSetting into the string stored for that key. */
export function serializeSetting(key: string, value: unknown): string {
    if (key === SettingKey.ProvidedDevices) {
        const list = Array.isArray(value) ? value : value ? [value] : [];
        return JSON.stringify(PROVIDED_DEVICE_CHOICES.filter((choice) => list.includes(choice)));
    }
    if (value === undefined || value === null) return '';
    return String(value);
}

/** Password keys that must never be written when the UI sends the placeholder. */
export const PASSWORD_KEYS: readonly string[] = [SettingKey.Password, SettingKey.IndoorPassword];
