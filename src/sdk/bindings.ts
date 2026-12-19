/**
 * koffi declarations for the HCNetSDK functions the plugin calls. Declarations only:
 * no logic lives here. Struct arguments are passed as Buffers built by structs.ts,
 * which keeps byte layouts unit-testable without the native library.
 *
 * Only the SDK worker thread imports this file.
 */

import type * as Koffi from 'koffi';

type Fn<A extends unknown[], R> = Koffi.KoffiFunc<(...args: A) => R>;
type Pointer = Buffer | null;

/** Typed handles to the SDK functions. BOOL results are 1 (TRUE) or 0 (FALSE). */
export interface HcNetSdk {
    SetSDKInitCfg: Fn<[type: number, value: Buffer], number>;
    Init: Fn<[], number>;
    Cleanup: Fn<[], number>;
    GetLastError: Fn<[], number>;
    GetSDKBuildVersion: Fn<[], number>;
    SetLogToFile: Fn<[level: number, dir: string | null, autoDelete: number], number>;
    SetConnectTime: Fn<[waitMs: number, tryTimes: number], number>;
    SetReconnect: Fn<[intervalMs: number, enable: number], number>;
    SetDVRMessageCallBack_V31: Fn<[callback: Koffi.IKoffiRegisteredCallback | null, user: Pointer], number>;
    SetExceptionCallBack_V30: Fn<
        [message: number, window: Pointer, callback: Koffi.IKoffiRegisteredCallback | null, user: Pointer],
        number
    >;
    Login_V40: Fn<[loginInfo: Buffer, deviceInfo: Buffer], number>;
    Logout: Fn<[userId: number], number>;
    SetupAlarmChan_V41: Fn<[userId: number, setup: Buffer], number>;
    CloseAlarmChan_V30: Fn<[alarmHandle: number], number>;
    GetCurrentAudioCompress: Fn<[userId: number, out: Buffer], number>;
    StartVoiceCom_MR_V30: Fn<[userId: number, channel: number, callback: null, user: Pointer], number>;
    VoiceComSendData: Fn<[voiceHandle: number, data: Buffer, size: number], number>;
    StopVoiceCom: Fn<[voiceHandle: number], number>;
    SetDVRConfig: Fn<[userId: number, command: number, channel: number, input: Buffer, size: number], number>;
    RemoteControl: Fn<[userId: number, command: number, input: Buffer, size: number], number>;
    STDXMLConfig: Fn<[userId: number, input: Buffer, output: Buffer], number>;
    CaptureJPEGPicture_NEW: Fn<
        [userId: number, channel: number, params: Buffer, out: Buffer, size: number, returned: number[]],
        number
    >;
    RebootDVR: Fn<[userId: number], number>;
}

/** Native callback prototypes. Created once per koffi instance. */
export interface CallbackTypes {
    /** BOOL MSGCallBack_V31(LONG lCommand, NET_DVR_ALARMER*, char* pAlarmInfo, DWORD dwBufLen, void* pUser). */
    message: Koffi.IKoffiCType;
    /** void fExceptionCallBack(DWORD dwType, LONG lUserID, LONG lHandle, void* pUser). */
    exception: Koffi.IKoffiCType;
}

/** Declares the callback prototypes. */
export function declareCallbacks(koffi: typeof Koffi): CallbackTypes {
    return {
        message: koffi.pointer(
            koffi.proto(
                'int HikMessageCallback(int lCommand, void *pAlarmer, void *pAlarmInfo, uint32_t dwBufLen, void *pUser)',
            ),
        ),
        exception: koffi.pointer(
            koffi.proto('void HikExceptionCallback(uint32_t dwType, int lUserID, int lHandle, void *pUser)'),
        ),
    };
}

/**
 * Loads libhcnetsdk and declares every function. Throws if a symbol is missing.
 * declareCallbacks() must run first so the named callback prototypes exist.
 */
export function loadBindings(koffi: typeof Koffi, libraryPath: string): HcNetSdk {
    const lib = koffi.load(libraryPath);
    const fn = <A extends unknown[], R>(definition: string) => lib.func(definition) as unknown as Fn<A, R>;
    return {
        SetSDKInitCfg: fn('int NET_DVR_SetSDKInitCfg(int type, void *value)'),
        Init: fn('int NET_DVR_Init()'),
        Cleanup: fn('int NET_DVR_Cleanup()'),
        GetLastError: fn('uint32_t NET_DVR_GetLastError()'),
        GetSDKBuildVersion: fn('uint32_t NET_DVR_GetSDKBuildVersion()'),
        SetLogToFile: fn('int NET_DVR_SetLogToFile(uint32_t level, const char *dir, int autoDelete)'),
        SetConnectTime: fn('int NET_DVR_SetConnectTime(uint32_t waitMs, uint32_t tryTimes)'),
        SetReconnect: fn('int NET_DVR_SetReconnect(uint32_t intervalMs, int enable)'),
        SetDVRMessageCallBack_V31: fn(
            'int NET_DVR_SetDVRMessageCallBack_V31(HikMessageCallback *callback, void *user)',
        ),
        SetExceptionCallBack_V30: fn(
            'int NET_DVR_SetExceptionCallBack_V30(uint32_t message, void *window, HikExceptionCallback *callback, void *user)',
        ),
        Login_V40: fn('int NET_DVR_Login_V40(void *loginInfo, _Out_ void *deviceInfo)'),
        Logout: fn('int NET_DVR_Logout(int userId)'),
        SetupAlarmChan_V41: fn('int NET_DVR_SetupAlarmChan_V41(int userId, void *setup)'),
        CloseAlarmChan_V30: fn('int NET_DVR_CloseAlarmChan_V30(int alarmHandle)'),
        GetCurrentAudioCompress: fn('int NET_DVR_GetCurrentAudioCompress(int userId, _Out_ void *out)'),
        StartVoiceCom_MR_V30: fn(
            'int NET_DVR_StartVoiceCom_MR_V30(int userId, uint32_t channel, void *callback, void *user)',
        ),
        VoiceComSendData: fn('int NET_DVR_VoiceComSendData(int voiceHandle, void *data, uint32_t size)'),
        StopVoiceCom: fn('int NET_DVR_StopVoiceCom(int voiceHandle)'),
        SetDVRConfig: fn(
            'int NET_DVR_SetDVRConfig(int userId, uint32_t command, int channel, void *input, uint32_t size)',
        ),
        RemoteControl: fn('int NET_DVR_RemoteControl(int userId, uint32_t command, void *input, uint32_t size)'),
        STDXMLConfig: fn('int NET_DVR_STDXMLConfig(int userId, void *input, _Inout_ void *output)'),
        CaptureJPEGPicture_NEW: fn(
            'int NET_DVR_CaptureJPEGPicture_NEW(int userId, int channel, void *params, _Out_ void *out, uint32_t size, _Out_ uint32_t *returned)',
        ),
        RebootDVR: fn('int NET_DVR_RebootDVR(int userId)'),
    };
}
