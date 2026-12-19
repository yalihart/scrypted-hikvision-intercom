/**
 * Numeric constants from Hikvision's HCNetSDK.h that this plugin uses.
 * Kept in one place so every magic number has a name and a source.
 */

/** NET_DVR_SetSDKInitCfg option types. */
export const InitCfg = {
    /** NET_SDK_INIT_CFG_SDK_PATH: folder that contains HCNetSDKCom/. */
    SdkPath: 2,
    /** NET_SDK_INIT_CFG_LIBEAY_PATH: full path of libcrypto. */
    LibcryptoPath: 3,
    /** NET_SDK_INIT_CFG_SSLEAY_PATH: full path of libssl. */
    LibsslPath: 4,
} as const;

/** lCommand values delivered to the message callback (MSGCallBack_V31). */
export const AlarmCommand = {
    /** COMM_ALARM_V30: NET_DVR_ALARMINFO_V30 (motion, video loss, ...). */
    AlarmV30: 0x4000,
    /** COMM_ALARM_ACS: NET_DVR_ACS_ALARM_INFO (access-control major/minor events). */
    Acs: 0x5002,
    /** COMM_UPLOAD_VIDEO_INTERCOM_EVENT: NET_DVR_VIDEO_INTERCOM_EVENT (unlock log, door contact, ...). */
    VideoIntercomEvent: 0x1132,
    /** COMM_ALARM_VIDEO_INTERCOM: NET_DVR_VIDEO_INTERCOM_ALARM (ring, dismiss, tamper, ...). */
    VideoIntercomAlarm: 0x1133,
    /** COMM_ISAPI_ALARM: NET_DVR_ALARM_ISAPI_INFO (ISAPI JSON/XML payload). */
    IsapiAlarm: 0x6009,
} as const;

/** NET_DVR_ALARMINFO_V30.dwAlarmType values we act on. */
export const AlarmV30Type = {
    MotionDetection: 3,
} as const;

/** NET_DVR_VIDEO_INTERCOM_ALARM.byAlarmType values (pergolafabio/Hikvision-Addons hcnetsdk.py). */
export const IntercomAlarmType = {
    ZoneAlarm: 1,
    Tampering: 2,
    DoorNotOpen: 5,
    DoorNotClosed: 6,
    AccessControlTampering: 16,
    DoorbellRinging: 17,
    DismissIncomingCall: 18,
    DoorOpenByExternalForce: 23,
} as const;

/** NET_DVR_VIDEO_INTERCOM_EVENT.byEventType values. */
export const IntercomEventType = {
    UnlockLog: 1,
    AuthenticationLog: 3,
    MagneticDoorStatus: 8,
} as const;

/** NET_DVR_RemoteControl / NET_DVR_SetDVRConfig command codes. */
export const ControlCommand = {
    /** NET_DVR_CONTROL_GATEWAY: open/close a door relay. */
    ControlGateway: 16009,
    /** NET_DVR_SET_CALL_SIGNAL: answer/hang up/reject a call (NET_DVR_VIDEO_CALL_PARAM). */
    SetCallSignal: 16036,
} as const;

/** NET_DVR_CONTROL_GATEWAY.byCommand. Only 1 (open) is proven by other projects; see PARITY.md row 12. */
export const GatewayCommand = {
    Close: 0,
    Open: 1,
    AlwaysOpen: 2,
    /** Restore normal (leave "always open/closed" mode). */
    Resume: 3,
} as const;
export type GatewayCommandValue = (typeof GatewayCommand)[keyof typeof GatewayCommand];

/** NET_DVR_VIDEO_CALL_PARAM.dwCmdType. */
export const CallSignal = {
    Request: 0,
    Cancel: 1,
    Answer: 2,
    Refuse: 3,
    Timeout: 4,
    End: 5,
} as const;
export type CallSignalValue = (typeof CallSignal)[keyof typeof CallSignal];

/** Exception types delivered to NET_DVR_SetExceptionCallBack_V30. */
export const ExceptionType = {
    /** EXCEPTION_ALARM: the alarm upload connection dropped. */
    Alarm: 0x8002,
    /** EXCEPTION_ALARMRECONNECT: the SDK re-established the alarm upload. */
    AlarmReconnect: 0x8006,
    /** EXCEPTION_RELOGIN: the user session is being re-logged in. */
    Relogin: 0x8040,
    /** RELOGIN_SUCCESS. */
    ReloginSuccess: 0x8041,
    /** EXCEPTION_AUDIOEXCHANGE: the voice talk link dropped. */
    AudioExchange: 0x8001,
} as const;

/** NET_DVR_COMPRESSION_AUDIO.byAudioEncType. */
export const AudioEncoding = {
    G722: 0,
    G711Ulaw: 1,
    G711Alaw: 2,
} as const;

/** One voice frame: 20 ms of 8 kHz G.711 = 160 bytes (proven in talk_test.py). */
export const VOICE_FRAME_BYTES = 160;
export const VOICE_FRAME_MS = 20;
/** G.711 mu-law encodes digital silence as 0xFF. */
export const ULAW_SILENCE = 0xff;
