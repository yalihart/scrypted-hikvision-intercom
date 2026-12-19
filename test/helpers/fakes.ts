/** Test doubles shared by the unit tests. Nothing here touches the real SDK. */

import { fail, hostError, ok, type Result } from '../../src/sdk/errors';
import type { SdkHost } from '../../src/sdk/host';
import type {
    AlarmMessage,
    ExceptionMessage,
    IsapiRequest,
    IsapiResponse,
    LoginResult,
    VoiceFailureMessage,
} from '../../src/sdk/protocol';
import type { LoginParams } from '../../src/sdk/structs';

/** Collects console lines as "level message". */
export function recordingConsole() {
    const lines: string[] = [];
    const log = (level: string) => (message: string) => lines.push(`${level} ${message}`);
    return { lines, info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug'), log: log('log') };
}

/** Manual clock: timers fire only when advance() passes their due time. */
export class FakeTimers {
    now = 0;
    private nextHandle = 1;
    private readonly timers = new Map<number, { due: number; callback: () => void }>();

    setTimeout = (callback: () => void, ms: number): unknown => {
        const handle = this.nextHandle++;
        this.timers.set(handle, { due: this.now + ms, callback });
        return handle;
    };

    clearTimeout = (handle: unknown): void => {
        this.timers.delete(handle as number);
    };

    /** Number of timers still waiting. */
    get pending(): number {
        return this.timers.size;
    }

    /** Moves time forward, firing due timers in order. */
    advance(ms: number): void {
        const end = this.now + ms;
        for (;;) {
            const next = [...this.timers.entries()].sort((a, b) => a[1].due - b[1].due)[0];
            if (!next || next[1].due > end) break;
            this.timers.delete(next[0]);
            this.now = next[1].due;
            next[1].callback();
        }
        this.now = end;
    }
}

/** Lets pending promise callbacks run. */
export async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

type Listener<T> = (value: T) => void;

/** Scripted SdkHost: each operation answers from a queue, or a default. */
export class FakeSdkHost implements SdkHost {
    readonly calls: string[] = [];
    loginResults: Array<Result<LoginResult>> = [];
    armResults: Array<Result<number>> = [];
    private nextUserId = 0;
    private readonly alarmListeners = new Set<Listener<AlarmMessage>>();
    private readonly exceptionListeners = new Set<Listener<ExceptionMessage>>();
    private readonly voiceListeners = new Set<Listener<VoiceFailureMessage>>();
    private readonly resetListeners = new Set<Listener<string>>();

    private record(name: string): void {
        this.calls.push(name);
    }

    async version() {
        return ok('6.1.8.101');
    }
    async login(params: LoginParams): Promise<Result<LoginResult>> {
        this.record(`login ${params.address}`);
        const queued = this.loginResults.shift();
        if (queued) return queued;
        return ok({
            userId: this.nextUserId++,
            device: { serialNumber: 'TEST123', audioChannels: 1, deviceType: 0, startTalkChannel: 1 },
        });
    }
    async logout(userId: number) {
        this.record(`logout ${userId}`);
        return ok(undefined);
    }
    async armAlarms(userId: number) {
        this.record(`arm ${userId}`);
        return this.armResults.shift() ?? ok(100 + userId);
    }
    async disarmAlarms(handle: number) {
        this.record(`disarm ${handle}`);
        return ok(undefined);
    }
    async getAudioEncoding() {
        return ok(1);
    }
    async startVoice() {
        return ok(7);
    }
    async queueVoice() {
        return ok(undefined);
    }
    async stopVoice() {
        return ok({ framesSent: 0, framesFailed: 0, silenceFrames: 0, droppedBytes: 0, lastErrorCode: 0 });
    }
    async sendCallSignal() {
        return ok(undefined);
    }
    async controlGateway(_userId: number, lockIndex: number, command: number) {
        this.record(`gateway ${lockIndex} ${command}`);
        return ok(undefined);
    }
    /** Answers ISAPI requests; by default every request fails. */
    isapiHandler: (request: IsapiRequest) => Result<IsapiResponse> = () => fail(hostError('isapi', 'not scripted'));
    /** Every ISAPI request, including its timeout. */
    readonly isapiRequests: IsapiRequest[] = [];
    async isapi(_userId: number, request: IsapiRequest) {
        this.isapiRequests.push(request);
        this.record(`isapi ${request.method} ${request.path}`);
        return this.isapiHandler(request);
    }
    async captureJpeg() {
        return ok(new Uint8Array([0xff, 0xd8]));
    }
    async reboot() {
        return ok(undefined);
    }
    onAlarm(listener: Listener<AlarmMessage>) {
        this.alarmListeners.add(listener);
        return () => this.alarmListeners.delete(listener);
    }
    onException(listener: Listener<ExceptionMessage>) {
        this.exceptionListeners.add(listener);
        return () => this.exceptionListeners.delete(listener);
    }
    onVoiceFailure(listener: Listener<VoiceFailureMessage>) {
        this.voiceListeners.add(listener);
        return () => this.voiceListeners.delete(listener);
    }
    onReset(listener: Listener<string>) {
        this.resetListeners.add(listener);
        return () => this.resetListeners.delete(listener);
    }
    async close() {}

    /** Delivers an alarm as the worker would. */
    emitAlarm(alarm: AlarmMessage): void {
        for (const listener of this.alarmListeners) listener(alarm);
    }

    /** Delivers an SDK exception callback. */
    emitException(exception: ExceptionMessage): void {
        for (const listener of this.exceptionListeners) listener(exception);
    }

    /** Simulates a worker restart. */
    emitReset(reason: string): void {
        for (const listener of this.resetListeners) listener(reason);
    }
}
