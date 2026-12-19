/**
 * The SDK worker thread. It owns the native library: NET_DVR_Init, every call,
 * both callbacks, and NET_DVR_Cleanup all happen on this one thread.
 *
 * Threading rules, from the Phase 2 spike on the KV9503 (docs/SPIKE.md):
 * - NET_DVR_GetLastError is per-thread. A koffi .async() call runs on a pool thread,
 *   so its error code is lost. Calls whose error code matters therefore run
 *   synchronously here; this only blocks this worker, never the plugin's main thread.
 * - Teardown calls (StopVoiceCom, CloseAlarmChan, Logout) can wait for an SDK thread
 *   that is itself waiting to deliver a callback to this thread. They use .async()
 *   so this thread keeps draining callbacks; their error codes are not needed.
 * - Callbacks only copy their data out and post it to the main thread; the SDK
 *   pointers are valid only during the callback.
 */

import path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type * as Koffi from 'koffi';
import { FramePacer, framesDue, framesToSkip } from '../talk';
import { declareCallbacks, loadBindings, type CallbackTypes, type HcNetSdk } from './bindings';
import { AlarmCommand, ControlCommand, InitCfg, VOICE_FRAME_BYTES } from './constants';
import { intercomEventPictureLength, intercomEventPicturePointer } from './alarm-picture';
import { fail, hostError, ok, sdkError, type Result } from './errors';
import type {
    HostMessage,
    IsapiRequest,
    IsapiResponse,
    LoginResult,
    OperationName,
    SdkOperations,
    VoiceStats,
    WorkerConfig,
    WorkerMessage,
} from './protocol';
import {
    AUDIO_COMPRESSION_SIZE,
    CONTROL_GATEWAY_SIZE,
    decodeAudioEncoding,
    decodeDeviceInfo,
    decodeXmlReturnedSize,
    DEVICE_INFO_V40_SIZE,
    encodeControlGateway,
    encodeJpegPara,
    encodeLoginInfo,
    encodeSetupAlarm,
    encodeVideoCallParam,
    encodeXmlConfigInput,
    encodeXmlConfigOutput,
    VIDEO_CALL_PARAM_SIZE,
} from './structs';
import type { LoginParams } from './structs';

/** Alarm payloads are copied up to this size; bigger ones carry pictures we do not use. */
const MAX_ALARM_COPY_BYTES = 4096;
const ISAPI_OUT_BYTES = 256 * 1024;
const ISAPI_STATUS_BYTES = 8 * 1024;
const JPEG_BYTES = 4 * 1024 * 1024;
const VOICE_TICK_MS = 10;
/** Report a failing voice link after this many consecutive send failures (0.5 s). */
const VOICE_FAILURE_REPORT_FRAMES = 25;

type Implementation = {
    [K in OperationName]: (
        ...args: Parameters<SdkOperations[K]>
    ) => Result<ReturnType<SdkOperations[K]>> | Promise<Result<ReturnType<SdkOperations[K]>>>;
};

interface VoiceState {
    pacer: FramePacer;
    timer: NodeJS.Timeout;
    startedAt: number;
    stats: VoiceStats;
    consecutiveFailures: number;
    failureReported: boolean;
    /** Frames written off after the worker was blocked (see framesToSkip). */
    skippedFrames: number;
}

function post(message: WorkerMessage, transfer: ArrayBuffer[] = []): void {
    parentPort?.postMessage(message, transfer);
}

/** Runs a koffi function on koffi's pool thread and resolves with its return value. */
function callAsync<A extends unknown[]>(fn: Koffi.KoffiFunc<(...args: A) => number>, ...args: A): Promise<number> {
    return new Promise((resolve) => {
        fn.async(...args, (error: unknown, result: number) => resolve(error ? 0 : result));
    });
}

/** Formats NET_DVR_GetSDKBuildVersion (one byte per part). */
export function formatSdkVersion(raw: number): string {
    return [(raw >>> 24) & 0xff, (raw >>> 16) & 0xff, (raw >>> 8) & 0xff, raw & 0xff].join('.');
}

export class SdkWorker implements Implementation {
    private readonly voices = new Map<number, VoiceState>();
    /** Open logins and alarm channels, so shutdown can close them before NET_DVR_Cleanup. */
    private readonly logins = new Set<number>();
    private readonly alarmHandles = new Set<number>();
    private callbacks: Koffi.IKoffiRegisteredCallback[] = [];

    constructor(
        private readonly koffi: typeof Koffi,
        private readonly sdk: HcNetSdk,
        private readonly callbackTypes: CallbackTypes,
    ) {}

    /** NET_DVR_SetSDKInitCfg + NET_DVR_Init + callbacks, in the order proven by hiksdk_common.py. */
    initialise(config: WorkerConfig): Result<{ version: string }> {
        const sdkPath = Buffer.alloc(384); // NET_DVR_LOCAL_SDK_PATH: sPath[256] + byRes[128]
        sdkPath.write(config.sdkDir + path.sep, 'utf8');
        this.sdk.SetSDKInitCfg(InitCfg.SdkPath, sdkPath);
        this.sdk.SetSDKInitCfg(InitCfg.LibcryptoPath, Buffer.from(path.join(config.sdkDir, 'libcrypto.so') + '\0'));
        this.sdk.SetSDKInitCfg(InitCfg.LibsslPath, Buffer.from(path.join(config.sdkDir, 'libssl.so') + '\0'));
        if (!this.sdk.Init()) return fail(sdkError('NET_DVR_Init', this.sdk.GetLastError()));

        if (config.sdkLogDir) this.sdk.SetLogToFile(1, config.sdkLogDir, 1);
        this.sdk.SetConnectTime(5000, 1);
        this.sdk.SetReconnect(10000, 1);
        this.registerCallbacks();
        return ok({ version: formatSdkVersion(this.sdk.GetSDKBuildVersion()) });
    }

    private registerCallbacks(): void {
        const types = this.callbackTypes;
        const onMessage = this.koffi.register(
            (command: number, alarmer: unknown, info: unknown, length: number): number => {
                this.forwardAlarm(command, alarmer, info, length);
                return 1;
            },
            types.message,
        );
        const onException = this.koffi.register((type: number, userId: number, handle: number): void => {
            post({ kind: 'exception', type, userId, handle });
        }, types.exception);
        this.callbacks = [onMessage, onException];
        this.sdk.SetDVRMessageCallBack_V31(onMessage, null);
        this.sdk.SetExceptionCallBack_V30(0, null, onException, null);
    }

    private forwardAlarm(command: number, alarmer: unknown, info: unknown, length: number): void {
        // NET_DVR_ALARMER: byUserIDValid @0, lUserID @8.
        const userIdValid = alarmer ? (this.koffi.decode(alarmer, 0, 'uint8_t') as number) : 0;
        const userId = userIdValid ? (this.koffi.decode(alarmer, 8, 'int32_t') as number) : -1;
        const size = info ? Math.min(length, MAX_ALARM_COPY_BYTES) : 0;
        const bytes: Uint8Array = size
            ? (this.koffi.decode(info, this.koffi.array('uint8_t', size, 'Typed')) as Uint8Array)
            : new Uint8Array(0);
        const picture = this.copyAlarmPicture(command, bytes);
        const transfer: ArrayBuffer[] = [bytes.buffer as ArrayBuffer];
        if (picture) transfer.push(picture.buffer as ArrayBuffer);
        post({ kind: 'alarm', userId, command, bytes, picture }, transfer);
    }

    /**
     * Follows pImage on a video-intercom event when dwPicDataLen is set.
     * Failures are ignored: the event itself is still forwarded.
     */
    private copyAlarmPicture(command: number, structBytes: Uint8Array): Uint8Array | undefined {
        if (command !== AlarmCommand.VideoIntercomEvent) return undefined;
        const length = intercomEventPictureLength(structBytes);
        const pointer = intercomEventPicturePointer(structBytes);
        if (!length || pointer === 0n) return undefined;
        try {
            return this.koffi.decode(pointer, this.koffi.array('uint8_t', length, 'Typed')) as Uint8Array;
        } catch {
            return undefined;
        }
    }

    version(): Result<string> {
        return ok(formatSdkVersion(this.sdk.GetSDKBuildVersion()));
    }

    login(params: LoginParams): Result<LoginResult> {
        let loginInfo: Buffer;
        try {
            loginInfo = encodeLoginInfo(params);
        } catch (e) {
            return fail(hostError('NET_DVR_Login_V40', (e as Error).message));
        }
        const deviceInfo = Buffer.alloc(DEVICE_INFO_V40_SIZE);
        const userId = this.sdk.Login_V40(loginInfo, deviceInfo);
        const code = userId < 0 ? this.sdk.GetLastError() : 0;
        loginInfo.fill(0); // the buffer held the password
        if (userId < 0) return fail(sdkError('NET_DVR_Login_V40', code));
        this.logins.add(userId);
        return ok({ userId, device: decodeDeviceInfo(deviceInfo) });
    }

    async logout(userId: number): Promise<Result<void>> {
        this.logins.delete(userId);
        await callAsync(this.sdk.Logout, userId);
        return ok(undefined);
    }

    armAlarms(userId: number): Result<number> {
        const handle = this.sdk.SetupAlarmChan_V41(userId, encodeSetupAlarm());
        if (handle < 0) return fail(sdkError('NET_DVR_SetupAlarmChan_V41', this.sdk.GetLastError()));
        this.alarmHandles.add(handle);
        return ok(handle);
    }

    async disarmAlarms(alarmHandle: number): Promise<Result<void>> {
        this.alarmHandles.delete(alarmHandle);
        await callAsync(this.sdk.CloseAlarmChan_V30, alarmHandle);
        return ok(undefined);
    }

    getAudioEncoding(userId: number): Result<number> {
        const out = Buffer.alloc(AUDIO_COMPRESSION_SIZE);
        if (!this.sdk.GetCurrentAudioCompress(userId, out)) {
            return fail(sdkError('NET_DVR_GetCurrentAudioCompress', this.sdk.GetLastError()));
        }
        return ok(decodeAudioEncoding(out));
    }

    startVoice(userId: number, channel: number): Result<number> {
        const handle = this.sdk.StartVoiceCom_MR_V30(userId, channel, null, null);
        if (handle < 0) return fail(sdkError('NET_DVR_StartVoiceCom_MR_V30', this.sdk.GetLastError()));
        const state: VoiceState = {
            pacer: new FramePacer(),
            startedAt: performance.now(),
            stats: { framesSent: 0, framesFailed: 0, silenceFrames: 0, droppedBytes: 0, lastErrorCode: 0 },
            consecutiveFailures: 0,
            failureReported: false,
            skippedFrames: 0,
            timer: setInterval(() => this.sendDueFrames(handle), VOICE_TICK_MS),
        };
        this.voices.set(handle, state);
        return ok(handle);
    }

    private sendDueFrames(handle: number): void {
        const state = this.voices.get(handle);
        if (!state) return;
        const { stats } = state;
        const now = performance.now();
        const done = stats.framesSent + stats.framesFailed + state.skippedFrames;
        // After a long synchronous SDK call, skip the missed time instead of bursting it.
        state.skippedFrames += framesToSkip(state.startedAt, now, done);
        const due = framesDue(state.startedAt, now, stats.framesSent + stats.framesFailed + state.skippedFrames);
        for (let i = 0; i < due; i++) {
            const { frame, padded } = state.pacer.nextFrame();
            if (padded) stats.silenceFrames++;
            if (this.sdk.VoiceComSendData(handle, frame, VOICE_FRAME_BYTES)) {
                stats.framesSent++;
                state.consecutiveFailures = 0;
                continue;
            }
            stats.framesFailed++;
            stats.lastErrorCode = this.sdk.GetLastError();
            state.consecutiveFailures++;
            if (state.consecutiveFailures >= VOICE_FAILURE_REPORT_FRAMES && !state.failureReported) {
                state.failureReported = true;
                post({ kind: 'voice-failure', voiceHandle: handle, stats: { ...stats } });
            }
        }
    }

    queueVoice(voiceHandle: number, audio: Uint8Array): Result<void> {
        const state = this.voices.get(voiceHandle);
        if (!state) return fail(hostError('queueVoice', `no voice session ${voiceHandle}`));
        state.stats.droppedBytes += state.pacer.push(audio);
        return ok(undefined);
    }

    async stopVoice(voiceHandle: number): Promise<Result<VoiceStats>> {
        const state = this.voices.get(voiceHandle);
        if (state) {
            clearInterval(state.timer);
            this.voices.delete(voiceHandle);
        }
        await callAsync(this.sdk.StopVoiceCom, voiceHandle);
        return ok(
            state?.stats ?? { framesSent: 0, framesFailed: 0, silenceFrames: 0, droppedBytes: 0, lastErrorCode: 0 },
        );
    }

    sendCallSignal(userId: number, cmdType: number): Result<void> {
        const param = encodeVideoCallParam(cmdType);
        if (!this.sdk.SetDVRConfig(userId, ControlCommand.SetCallSignal, 1, param, VIDEO_CALL_PARAM_SIZE)) {
            return fail(sdkError('NET_DVR_SetDVRConfig(NET_DVR_SET_CALL_SIGNAL)', this.sdk.GetLastError()));
        }
        return ok(undefined);
    }

    controlGateway(userId: number, lockIndex: number, command: number): Result<void> {
        const param = encodeControlGateway(lockIndex, command);
        if (!this.sdk.RemoteControl(userId, ControlCommand.ControlGateway, param, CONTROL_GATEWAY_SIZE)) {
            return fail(sdkError('NET_DVR_RemoteControl(NET_DVR_CONTROL_GATEWAY)', this.sdk.GetLastError()));
        }
        return ok(undefined);
    }

    isapi(userId: number, request: IsapiRequest): Result<IsapiResponse> {
        // Node keeps Buffer memory in place, so the addresses stay valid for this synchronous call.
        const requestLine = Buffer.from(`${request.method} ${request.path}\0`);
        const body = request.body ? Buffer.from(request.body + '\0') : undefined;
        const out = Buffer.alloc(ISAPI_OUT_BYTES);
        const status = Buffer.alloc(ISAPI_STATUS_BYTES);
        const input = encodeXmlConfigInput({
            requestAddress: this.koffi.address(requestLine),
            requestLength: requestLine.length - 1,
            bodyAddress: body ? this.koffi.address(body) : 0n,
            bodyLength: body ? body.length - 1 : 0,
            timeoutMs: request.timeoutMs ?? 5000,
        });
        const output = encodeXmlConfigOutput({
            outAddress: this.koffi.address(out),
            outSize: out.length,
            statusAddress: this.koffi.address(status),
            statusSize: status.length,
        });
        const succeeded = this.sdk.STDXMLConfig(userId, input, output);
        const code = succeeded ? 0 : this.sdk.GetLastError();
        const statusText = status.subarray(0, Math.max(0, status.indexOf(0))).toString('utf8');
        if (!succeeded) {
            return fail(
                sdkError(`ISAPI ${request.method} ${request.path}`, code, statusText.slice(0, 400) || undefined),
            );
        }
        const size = Math.min(decodeXmlReturnedSize(output), out.length);
        return ok({ body: out.subarray(0, size).toString('utf8'), status: statusText });
    }

    captureJpeg(userId: number, channel: number): Result<Uint8Array> {
        const out = Buffer.alloc(JPEG_BYTES);
        const returned = [0];
        if (!this.sdk.CaptureJPEGPicture_NEW(userId, channel, encodeJpegPara(), out, out.length, returned)) {
            return fail(sdkError('NET_DVR_CaptureJPEGPicture_NEW', this.sdk.GetLastError()));
        }
        return ok(new Uint8Array(out.subarray(0, returned[0])));
    }

    reboot(userId: number): Result<void> {
        if (!this.sdk.RebootDVR(userId)) return fail(sdkError('NET_DVR_RebootDVR', this.sdk.GetLastError()));
        return ok(undefined);
    }

    /**
     * Tears the SDK down in a safe order: stop talk, close alarm channels, log out, detach
     * the callbacks, NET_DVR_Cleanup, and only then free the koffi callback trampolines, so
     * the SDK can never call into freed memory while its threads wind down.
     */
    async shutdown(): Promise<void> {
        for (const handle of [...this.voices.keys()]) await this.stopVoice(handle);
        for (const handle of [...this.alarmHandles]) await this.disarmAlarms(handle);
        for (const userId of [...this.logins]) await this.logout(userId);
        this.sdk.SetDVRMessageCallBack_V31(null, null);
        this.sdk.SetExceptionCallBack_V30(0, null, null, null);
        this.sdk.Cleanup();
        for (const callback of this.callbacks) this.koffi.unregister(callback);
        this.callbacks = [];
    }
}

async function dispatch(worker: SdkWorker, message: HostMessage): Promise<void> {
    if (message.kind === 'shutdown') {
        await worker.shutdown();
        process.exit(0);
    }
    let result: Result<unknown>;
    try {
        const method = worker[message.op] as (...args: unknown[]) => Result<unknown> | Promise<Result<unknown>>;
        result = await method.apply(worker, message.args);
    } catch (e) {
        result = fail(hostError(message.op, (e as Error).message));
    }
    post({ kind: 'result', id: message.id, result });
}

function start(): void {
    const config = workerData as WorkerConfig;
    let worker: SdkWorker;
    try {
        // A plain require: the module path is only known at runtime (Scrypted installs koffi per plugin).
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const koffi = require(config.koffiPath) as typeof Koffi;
        // The callback prototypes must exist before the functions that take them are declared.
        const callbackTypes = declareCallbacks(koffi);
        const sdk = loadBindings(koffi, path.join(config.sdkDir, 'libhcnetsdk.so'));
        worker = new SdkWorker(koffi, sdk, callbackTypes);
    } catch (e) {
        post({ kind: 'ready', result: fail(hostError('load HCNetSDK', (e as Error).message)) });
        return;
    }
    const ready = worker.initialise(config);
    post({ kind: 'ready', result: ready });
    if (!ready.ok) return;
    parentPort?.on('message', (message: HostMessage) => void dispatch(worker, message));
}

// Only start when loaded as the SDK worker thread (tests import the class directly).
if (!isMainThread && parentPort) start();
