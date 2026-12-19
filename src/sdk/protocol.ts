/**
 * Messages exchanged between the plugin (main thread) and the SDK worker thread.
 *
 * Every SDK operation is listed once in SdkOperations. The host turns each entry
 * into an async method returning Result<...>, and the worker implements it with
 * synchronous koffi calls, so the type system keeps both sides in step.
 */

import type { Result } from './errors';
import type { DeviceInfo, LoginParams } from './structs';

/** A logged-in session on one device. */
export interface LoginResult {
    userId: number;
    device: DeviceInfo;
}

/** One ISAPI request sent through NET_DVR_STDXMLConfig. */
export interface IsapiRequest {
    method: 'GET' | 'PUT' | 'POST' | 'DELETE';
    /** Path starting with /ISAPI/. */
    path: string;
    body?: string;
    /** Defaults to XML on the HTTP transport. */
    contentType?: string;
    timeoutMs?: number;
}

/** The device's reply to an ISAPI request. */
export interface IsapiResponse {
    body: string;
    /** The ISAPI ResponseStatus document, if the device sent one. */
    status: string;
}

/** Counters for one voice session, reported when it stops or starts failing. */
export interface VoiceStats {
    framesSent: number;
    framesFailed: number;
    silenceFrames: number;
    droppedBytes: number;
    lastErrorCode: number;
}

/** The operations the worker performs. Each returns synchronously inside the worker. */
export interface SdkOperations {
    /** NET_DVR_GetSDKBuildVersion as "a.b.c.d". */
    version(): string;
    login(params: LoginParams): LoginResult;
    logout(userId: number): void;
    /** Opens the alarm upload channel and returns its handle. */
    armAlarms(userId: number): number;
    disarmAlarms(alarmHandle: number): void;
    /** NET_DVR_GetCurrentAudioCompress: the talk codec (see AudioEncoding). */
    getAudioEncoding(userId: number): number;
    /** Opens a voice talk session (NULL data callback) and starts the 20 ms send clock. */
    startVoice(userId: number, channel: number): number;
    /** Queues encoded audio for the send clock. Never blocks on the network. */
    queueVoice(voiceHandle: number, audio: Uint8Array): void;
    /** Stops the send clock and closes the voice session. */
    stopVoice(voiceHandle: number): VoiceStats;
    sendCallSignal(userId: number, cmdType: number): void;
    controlGateway(userId: number, lockIndex: number, command: number): void;
    isapi(userId: number, request: IsapiRequest): IsapiResponse;
    captureJpeg(userId: number, channel: number): Uint8Array;
    reboot(userId: number): void;
}

export type OperationName = keyof SdkOperations;

/** Main → worker: run one operation. */
export interface CallMessage<K extends OperationName = OperationName> {
    kind: 'call';
    id: number;
    op: K;
    args: Parameters<SdkOperations[K]>;
}

/** Worker → main: the result of one operation. */
export interface ResultMessage {
    kind: 'result';
    id: number;
    result: Result<unknown>;
}

/** Worker → main: the SDK finished initialising (or failed to). */
export interface ReadyMessage {
    kind: 'ready';
    result: Result<{ version: string }>;
}

/** Worker → main: one alarm from the message callback, copied out of SDK memory. */
export interface AlarmMessage {
    kind: 'alarm';
    userId: number;
    command: number;
    bytes: Uint8Array;
    /** JPEG copied from pImage when the 0x1132 payload carries one. */
    picture?: Uint8Array;
}

/** Worker → main: one exception from the exception callback. */
export interface ExceptionMessage {
    kind: 'exception';
    type: number;
    userId: number;
    handle: number;
}

/** Worker → main: a voice session is failing to send (for example the link dropped). */
export interface VoiceFailureMessage {
    kind: 'voice-failure';
    voiceHandle: number;
    stats: VoiceStats;
}

/** Main → worker: close every session, call NET_DVR_Cleanup and exit. */
export interface ShutdownMessage {
    kind: 'shutdown';
}

export type HostMessage = CallMessage | ShutdownMessage;

export type WorkerMessage = ResultMessage | ReadyMessage | AlarmMessage | ExceptionMessage | VoiceFailureMessage;

/** Data passed to the worker when it starts. */
export interface WorkerConfig {
    /** Folder holding libhcnetsdk.so and HCNetSDKCom/. */
    sdkDir: string;
    /** Absolute path of the koffi module, resolved by the main thread. */
    koffiPath: string;
    /** When set, the SDK writes its own logs here (level 1, errors only). */
    sdkLogDir?: string;
}
