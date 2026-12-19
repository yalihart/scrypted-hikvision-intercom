/**
 * Byte layouts of the HCNetSDK structs this plugin sends and receives.
 *
 * Everything here works on plain Buffers and has no koffi import, so it can be
 * unit-tested against recorded payloads. Offsets assume the 64-bit Linux ABI
 * (8-byte pointers, natural alignment), which is the only ABI v1 supports.
 * Each layout cites where it comes from; "observed" means we matched it against
 * a payload recorded from a DS-KV9503-WBE1 (see test/fixtures).
 */

import { IntercomEventType } from './constants';

const POINTER_BYTES = 8;

/** Writes a NUL-terminated UTF-8 string into a fixed-size char field, refusing values that do not fit. */
function writeFixedString(buffer: Buffer, offset: number, size: number, value: string, field: string): void {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length >= size) {
        throw new RangeError(`${field} is too long (max ${size - 1} bytes)`);
    }
    bytes.copy(buffer, offset);
}

/** Reads a NUL-terminated string from a fixed-size char field. */
export function readFixedString(bytes: Uint8Array, offset: number, size: number): string {
    const end = Math.min(offset + size, bytes.length);
    const field = Buffer.from(bytes.buffer, bytes.byteOffset + offset, Math.max(0, end - offset));
    const nul = field.indexOf(0);
    return field.subarray(0, nul === -1 ? field.length : nul).toString('utf8');
}

function view(bytes: Uint8Array): DataView {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A device-local wall-clock time as sent by the doorbell (no time zone). */
export interface DeviceTime {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
}

/** NET_DVR_TIME_EX: WORD year, then one byte each for month..second (observed). */
export function decodeTimeEx(bytes: Uint8Array, offset: number): DeviceTime {
    const v = view(bytes);
    return {
        year: v.getUint16(offset, true),
        month: bytes[offset + 2],
        day: bytes[offset + 3],
        hour: bytes[offset + 4],
        minute: bytes[offset + 5],
        second: bytes[offset + 6],
    };
}

/** NET_DVR_TIME: six DWORDs, year..second (HCNetSDK.h). */
export function decodeTime(bytes: Uint8Array, offset: number): DeviceTime {
    const v = view(bytes);
    const at = (i: number) => v.getUint32(offset + i * 4, true);
    return { year: at(0), month: at(1), day: at(2), hour: at(3), minute: at(4), second: at(5) };
}

// ---------------------------------------------------------------------------
// Login

/** sizeof(NET_DVR_USER_LOGIN_INFO) on 64-bit Linux: 412 bytes of fields padded to 8. */
export const LOGIN_INFO_SIZE = 416;
/** Generous output buffer for NET_DVR_DEVICEINFO_V40 (the real struct is smaller). */
export const DEVICE_INFO_V40_SIZE = 512;

/** What NET_DVR_Login_V40 needs. */
export interface LoginParams {
    address: string;
    port: number;
    username: string;
    password: string;
}

/**
 * Encodes NET_DVR_USER_LOGIN_INFO for a synchronous login:
 * sDeviceAddress[129] @0, byUseTransport @129, wPort @130, sUserName[64] @132,
 * sPassword[64] @196, fLoginResultCallBack @264 (NULL), pUser @272, bUseAsynLogin @280 (0).
 * The caller must zero the buffer after use because it holds the password.
 */
export function encodeLoginInfo(params: LoginParams): Buffer {
    const buffer = Buffer.alloc(LOGIN_INFO_SIZE);
    writeFixedString(buffer, 0, 129, params.address, 'address');
    buffer.writeUInt16LE(params.port, 130);
    writeFixedString(buffer, 132, 64, params.username, 'username');
    writeFixedString(buffer, 196, 64, params.password, 'password');
    return buffer;
}

/** The parts of NET_DVR_DEVICEINFO_V40 the plugin uses. */
export interface DeviceInfo {
    serialNumber: string;
    /** NET_DVR_DEVICEINFO_V30.wDevType. */
    deviceType: number;
    audioChannels: number;
    startTalkChannel: number;
}

/** Decodes the leading NET_DVR_DEVICEINFO_V30 of NET_DVR_DEVICEINFO_V40 (observed: serial, audio channels). */
export function decodeDeviceInfo(bytes: Uint8Array): DeviceInfo {
    return {
        serialNumber: readFixedString(bytes, 0, 48),
        audioChannels: bytes[54],
        deviceType: view(bytes).getUint16(62, true),
        startTalkChannel: bytes[67],
    };
}

// ---------------------------------------------------------------------------
// Alarm channel

/** sizeof(NET_DVR_SETUPALARM_PARAM) as used with NET_DVR_SetupAlarmChan_V41. */
export const SETUP_ALARM_SIZE = 20;

/**
 * Encodes NET_DVR_SETUPALARM_PARAM: level 1 (medium), byAlarmInfoType 1 (new structs),
 * bySupport 0 (bit 1 clear: no backlog of old events), byDeployType 0 (client deploy,
 * which coexists with Hik-Connect and other clients; proven in sdk_listen.py and the spike).
 */
export function encodeSetupAlarm(): Buffer {
    const buffer = Buffer.alloc(SETUP_ALARM_SIZE);
    buffer.writeUInt32LE(SETUP_ALARM_SIZE, 0);
    buffer[4] = 1; // byLevel
    buffer[5] = 1; // byAlarmInfoType
    return buffer;
}

// ---------------------------------------------------------------------------
// Door, call, audio, snapshot

/** sizeof(NET_DVR_CONTROL_GATEWAY). */
export const CONTROL_GATEWAY_SIZE = 172;

/**
 * Encodes NET_DVR_CONTROL_GATEWAY (pergolafabio doorbell.py:166):
 * dwSize, dwGatewayIndex=1, byCommand, byLockType=0, wLockID (0-based),
 * byControlSrc[32] (must not be empty), byControlType=1.
 */
export function encodeControlGateway(lockIndex: number, command: number): Buffer {
    const buffer = Buffer.alloc(CONTROL_GATEWAY_SIZE);
    buffer.writeUInt32LE(CONTROL_GATEWAY_SIZE, 0);
    buffer.writeUInt32LE(1, 4);
    buffer[8] = command;
    buffer[9] = 0;
    buffer.writeInt16LE(lockIndex, 10);
    // The device rejects an empty control source; any short identifier works.
    writeFixedString(buffer, 12, 32, 'scrypted', 'byControlSrc');
    buffer[44] = 1;
    return buffer;
}

/** sizeof(NET_DVR_VIDEO_CALL_PARAM). */
export const VIDEO_CALL_PARAM_SIZE = 136;

/** Encodes NET_DVR_VIDEO_CALL_PARAM with only dwSize and dwCmdType set. */
export function encodeVideoCallParam(cmdType: number): Buffer {
    const buffer = Buffer.alloc(VIDEO_CALL_PARAM_SIZE);
    buffer.writeUInt32LE(VIDEO_CALL_PARAM_SIZE, 0);
    buffer.writeUInt32LE(cmdType, 4);
    return buffer;
}

/** Output buffer size for NET_DVR_COMPRESSION_AUDIO (8 bytes; padded). */
export const AUDIO_COMPRESSION_SIZE = 16;

/** Decodes NET_DVR_COMPRESSION_AUDIO.byAudioEncType (observed: 1 = G.711 mu-law). */
export function decodeAudioEncoding(bytes: Uint8Array): number {
    return bytes[0];
}

/** Encodes NET_DVR_JPEGPARA: wPicSize 0xff (current resolution), wPicQuality 0 (best). */
export function encodeJpegPara(): Buffer {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt16LE(0xff, 0);
    buffer.writeUInt16LE(0, 2);
    return buffer;
}

// ---------------------------------------------------------------------------
// ISAPI over the SDK (NET_DVR_STDXMLConfig)

/** sizeof(NET_DVR_XML_CONFIG_INPUT) and sizeof(NET_DVR_XML_CONFIG_OUTPUT) on 64-bit. */
export const XML_CONFIG_SIZE = 72;

/** Native addresses and sizes for one STDXMLConfig request. */
export interface XmlConfigInput {
    requestAddress: bigint;
    requestLength: number;
    bodyAddress: bigint;
    bodyLength: number;
    timeoutMs: number;
}

/**
 * Encodes NET_DVR_XML_CONFIG_INPUT: dwSize @0, lpRequestUrl @8, dwRequestUrlLen @16,
 * lpInBuffer @24, dwInBufferSize @32, dwRecvTimeOut @36 (observed working in the spike).
 */
export function encodeXmlConfigInput(input: XmlConfigInput): Buffer {
    const buffer = Buffer.alloc(XML_CONFIG_SIZE);
    buffer.writeUInt32LE(XML_CONFIG_SIZE, 0);
    buffer.writeBigUInt64LE(input.requestAddress, POINTER_BYTES);
    buffer.writeUInt32LE(input.requestLength, 16);
    buffer.writeBigUInt64LE(input.bodyAddress, 24);
    buffer.writeUInt32LE(input.bodyLength, 32);
    buffer.writeUInt32LE(input.timeoutMs, 36);
    return buffer;
}

/** Native output buffers for one STDXMLConfig request. */
export interface XmlConfigOutput {
    outAddress: bigint;
    outSize: number;
    statusAddress: bigint;
    statusSize: number;
}

/**
 * Encodes NET_DVR_XML_CONFIG_OUTPUT: dwSize @0, lpOutBuffer @8, dwOutBufferSize @16,
 * dwReturnedXMLSize @20 (written by the SDK), lpStatusBuffer @24, dwStatusSize @32.
 */
export function encodeXmlConfigOutput(output: XmlConfigOutput): Buffer {
    const buffer = Buffer.alloc(XML_CONFIG_SIZE);
    buffer.writeUInt32LE(XML_CONFIG_SIZE, 0);
    buffer.writeBigUInt64LE(output.outAddress, POINTER_BYTES);
    buffer.writeUInt32LE(output.outSize, 16);
    buffer.writeBigUInt64LE(output.statusAddress, 24);
    buffer.writeUInt32LE(output.statusSize, 32);
    return buffer;
}

/** Reads dwReturnedXMLSize from an NET_DVR_XML_CONFIG_OUTPUT the SDK has filled in. */
export function decodeXmlReturnedSize(output: Uint8Array): number {
    return view(output).getUint32(20, true);
}

// ---------------------------------------------------------------------------
// Alarm payloads (message callback)

/**
 * Alarm payloads come from the device, so a short one must not crash the decoder:
 * missing bytes read as zero.
 */
function atLeast(bytes: Uint8Array, size: number): Uint8Array {
    if (bytes.length >= size) return bytes;
    const padded = new Uint8Array(size);
    padded.set(bytes);
    return padded;
}

/** NET_DVR_ALARMINFO_V30.dwAlarmType @0 (observed: 3 = motion). */
export function decodeAlarmV30Type(bytes: Uint8Array): number {
    return view(atLeast(bytes, 4)).getUint32(0, true);
}

/** The fields of NET_DVR_ACS_ALARM_INFO the plugin uses. */
export interface AcsAlarm {
    major: number;
    minor: number;
    time: DeviceTime;
    /** struAcsEventInfo.dwDoorNo (1-based); 0 when the event is not about a door. */
    doorNo: number;
}

/** Offset of struAcsEventInfo.dwDoorNo: 12 + NET_DVR_TIME(24) + sNetUser(16) + NET_DVR_IPADDR(144) + 44. */
const ACS_DOOR_NO_OFFSET = 240;

/**
 * Decodes NET_DVR_ACS_ALARM_INFO (HCNetSDK.h layout). Not yet observed on the KV9503:
 * the station sends door and unlock activity as video-intercom events instead.
 */
export function decodeAcsAlarm(payload: Uint8Array): AcsAlarm {
    const bytes = atLeast(payload, 36);
    const v = view(bytes);
    return {
        major: v.getUint32(4, true),
        minor: v.getUint32(8, true),
        time: decodeTime(bytes, 12),
        doorNo: bytes.length >= ACS_DOOR_NO_OFFSET + 4 ? v.getUint32(ACS_DOOR_NO_OFFSET, true) : 0,
    };
}

/** Header shared by NET_DVR_VIDEO_INTERCOM_ALARM and NET_DVR_VIDEO_INTERCOM_EVENT (observed). */
interface IntercomHeader {
    time: DeviceTime;
    /** Device number, for example "10010100000". */
    deviceNumber: string;
}

function decodeIntercomHeader(bytes: Uint8Array): IntercomHeader {
    return { time: decodeTimeEx(bytes, 4), deviceNumber: readFixedString(bytes, 12, 32) };
}

/** NET_DVR_VIDEO_INTERCOM_ALARM: byAlarmType @44 (observed: 6, 23). */
export interface IntercomAlarm extends IntercomHeader {
    alarmType: number;
}

/** Decodes NET_DVR_VIDEO_INTERCOM_ALARM. */
export function decodeIntercomAlarm(payload: Uint8Array): IntercomAlarm {
    const bytes = atLeast(payload, 48);
    return { ...decodeIntercomHeader(bytes), alarmType: bytes[44] };
}

/** NET_DVR_UNLOCK_RECORD_INFO inside a video-intercom event (observed). */
export interface UnlockRecord {
    /** 1 password, 3 card, 4 householder, 5 platform, 7 QR code, 8 face, 9 fingerprint. */
    unlockType: number;
    controlSource: string;
    /** wLockID: 0-based lock index. */
    lockIndex: number;
    lockName: string;
}

/** NET_DVR_VIDEO_INTERCOM_EVENT: byEventType @44 and the union @48. */
export interface IntercomEvent extends IntercomHeader {
    eventType: number;
    unlock?: UnlockRecord;
    /** Magnetic door contact: true when open (observed 1 right after an unlock). */
    doorOpen?: boolean;
}

/** Decodes NET_DVR_VIDEO_INTERCOM_EVENT for the event types the plugin uses. */
export function decodeIntercomEvent(payload: Uint8Array): IntercomEvent {
    const bytes = atLeast(payload, 140);
    const event: IntercomEvent = { ...decodeIntercomHeader(bytes), eventType: bytes[44] };
    if (event.eventType === IntercomEventType.UnlockLog) {
        event.unlock = {
            unlockType: bytes[48],
            controlSource: readFixedString(bytes, 52, 32),
            lockIndex: view(bytes).getUint16(104, true),
            lockName: readFixedString(bytes, 108, 32),
        };
    } else if (event.eventType === IntercomEventType.MagneticDoorStatus) {
        event.doorOpen = bytes[48] === 1;
    }
    return event;
}
