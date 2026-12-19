/**
 * SdkHost: the plugin's only door to HCNetSDK. Every call is sent to the SDK
 * worker thread (host-worker.ts) and comes back as a Result, so the plugin's
 * main thread never blocks on native code.
 *
 * The host also protects the plugin from a wedged native library. If a call does
 * not answer within callTimeoutMs, or the worker dies, the SDK's state in this process
 * can no longer be trusted, so the host does NOT start a fresh SDK in the same process.
 * It asks the worker for a best-effort Logout/Cleanup with a short deadline, tells
 * listeners through onReset() that every login is gone, and reports onFatal() so the
 * plugin can ask Scrypted to restart it.
 */

import { fail, hostError, type Result } from './errors';
import type {
    AlarmMessage,
    CallMessage,
    ExceptionMessage,
    HostMessage,
    IsapiRequest,
    IsapiResponse,
    LoginResult,
    OperationName,
    SdkOperations,
    VoiceFailureMessage,
    VoiceStats,
    WorkerConfig,
    WorkerMessage,
} from './protocol';
import type { LoginParams } from './structs';

type AsyncResult<K extends OperationName> = Promise<Result<ReturnType<SdkOperations[K]>>>;

/** Async, Result-returning view of every SDK operation, plus event subscriptions. */
export interface SdkHost {
    version(): AsyncResult<'version'>;
    login(params: LoginParams): Promise<Result<LoginResult>>;
    logout(userId: number): AsyncResult<'logout'>;
    armAlarms(userId: number): AsyncResult<'armAlarms'>;
    disarmAlarms(alarmHandle: number): AsyncResult<'disarmAlarms'>;
    getAudioEncoding(userId: number): AsyncResult<'getAudioEncoding'>;
    startVoice(userId: number, channel: number): AsyncResult<'startVoice'>;
    queueVoice(voiceHandle: number, audio: Uint8Array): AsyncResult<'queueVoice'>;
    stopVoice(voiceHandle: number): Promise<Result<VoiceStats>>;
    sendCallSignal(userId: number, cmdType: number): AsyncResult<'sendCallSignal'>;
    controlGateway(userId: number, lockIndex: number, command: number): AsyncResult<'controlGateway'>;
    isapi(userId: number, request: IsapiRequest): Promise<Result<IsapiResponse>>;
    captureJpeg(userId: number, channel: number): AsyncResult<'captureJpeg'>;
    reboot(userId: number): AsyncResult<'reboot'>;

    /** Each listener returns an unsubscribe function. */
    onAlarm(listener: (alarm: AlarmMessage) => void): () => void;
    onException(listener: (exception: ExceptionMessage) => void): () => void;
    onVoiceFailure(listener: (failure: VoiceFailureMessage) => void): () => void;
    /** The worker restarted: every userId and handle from before is invalid. */
    onReset(listener: (reason: string) => void): () => void;
    close(): Promise<void>;
}

/** The subset of worker_threads.Worker the host uses (lets tests use a fake). */
export interface WorkerLike {
    postMessage(message: HostMessage): void;
    on(event: 'message', listener: (message: WorkerMessage) => void): void;
    on(event: 'error', listener: (error: Error) => void): void;
    on(event: 'exit', listener: (code: number) => void): void;
    terminate(): Promise<number>;
}

export type WorkerFactory = (config: WorkerConfig) => WorkerLike;

export interface HostOptions {
    createWorker: WorkerFactory;
    /** Longest any single call may take (login can take ConnectTime x retries). */
    callTimeoutMs?: number;
    readyTimeoutMs?: number;
    /** Minimum gap between two worker restarts, so a crash loop does not spin. */
    restartBackoffMs?: number;
    /** How long a best-effort Logout/Cleanup may take after a fatal error. */
    fatalShutdownMs?: number;
    /** Called once when the SDK can no longer be used in this process. */
    onFatal?: (reason: string) => void;
    console: Pick<Console, 'info' | 'warn' | 'error'>;
    now?: () => number;
}

interface Pending {
    resolve: (result: Result<unknown>) => void;
    timer: NodeJS.Timeout;
    op: OperationName;
}

/** Tiny typed listener list. */
class Listeners<T> {
    private readonly set = new Set<(value: T) => void>();
    add(listener: (value: T) => void): () => void {
        this.set.add(listener);
        return () => this.set.delete(listener);
    }
    emit(value: T): void {
        for (const listener of [...this.set]) listener(value);
    }
}

/** SdkHost backed by one worker thread. */
export class WorkerSdkHost implements SdkHost {
    private worker: WorkerLike | undefined;
    private starting: Promise<Result<{ version: string }>> | undefined;
    private readonly pending = new Map<number, Pending>();
    private nextId = 1;
    private lastStart = -Infinity;
    private closed = false;
    private fatalReason: string | undefined;
    private readonly alarms = new Listeners<AlarmMessage>();
    private readonly exceptions = new Listeners<ExceptionMessage>();
    private readonly voiceFailures = new Listeners<VoiceFailureMessage>();
    private readonly resets = new Listeners<string>();
    private readonly callTimeoutMs: number;
    private readonly readyTimeoutMs: number;
    private readonly restartBackoffMs: number;
    private readonly now: () => number;

    constructor(
        private readonly config: WorkerConfig,
        private readonly options: HostOptions,
    ) {
        this.callTimeoutMs = options.callTimeoutMs ?? 30_000;
        this.readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
        this.restartBackoffMs = options.restartBackoffMs ?? 5_000;
        this.now = options.now ?? Date.now;
    }

    version() {
        return this.call('version', []);
    }
    login(params: LoginParams) {
        return this.call('login', [params]);
    }
    logout(userId: number) {
        return this.call('logout', [userId]);
    }
    armAlarms(userId: number) {
        return this.call('armAlarms', [userId]);
    }
    disarmAlarms(alarmHandle: number) {
        return this.call('disarmAlarms', [alarmHandle]);
    }
    getAudioEncoding(userId: number) {
        return this.call('getAudioEncoding', [userId]);
    }
    startVoice(userId: number, channel: number) {
        return this.call('startVoice', [userId, channel]);
    }
    queueVoice(voiceHandle: number, audio: Uint8Array) {
        return this.call('queueVoice', [voiceHandle, audio]);
    }
    stopVoice(voiceHandle: number) {
        return this.call('stopVoice', [voiceHandle]);
    }
    sendCallSignal(userId: number, cmdType: number) {
        return this.call('sendCallSignal', [userId, cmdType]);
    }
    controlGateway(userId: number, lockIndex: number, command: number) {
        return this.call('controlGateway', [userId, lockIndex, command]);
    }
    isapi(userId: number, request: IsapiRequest) {
        return this.call('isapi', [userId, request]);
    }
    captureJpeg(userId: number, channel: number) {
        return this.call('captureJpeg', [userId, channel]);
    }
    reboot(userId: number) {
        return this.call('reboot', [userId]);
    }

    onAlarm(listener: (alarm: AlarmMessage) => void) {
        return this.alarms.add(listener);
    }
    onException(listener: (exception: ExceptionMessage) => void) {
        return this.exceptions.add(listener);
    }
    onVoiceFailure(listener: (failure: VoiceFailureMessage) => void) {
        return this.voiceFailures.add(listener);
    }
    onReset(listener: (reason: string) => void) {
        return this.resets.add(listener);
    }

    /** Starts the worker if needed and resolves when NET_DVR_Init has finished. */
    ensureStarted(): Promise<Result<{ version: string }>> {
        if (this.closed) {
            const detail = this.fatalReason
                ? `SDK stopped (${this.fatalReason}); waiting for the plugin restart`
                : 'host is closed';
            return Promise.resolve(fail(hostError('start SDK worker', detail)));
        }
        if (!this.starting) this.starting = this.startWorker();
        return this.starting;
    }

    /** Asks the worker to log out of everything and run NET_DVR_Cleanup, then stops it. */
    async close(): Promise<void> {
        this.closed = true;
        const worker = this.worker;
        this.worker = undefined;
        this.starting = undefined;
        this.failAll('host closed');
        if (worker) await this.shutdownWorker(worker, 5000);
    }

    /** Asks the worker to log out and run NET_DVR_Cleanup, waits up to deadlineMs, then terminates it. */
    private async shutdownWorker(worker: WorkerLike, deadlineMs: number): Promise<void> {
        const exited = new Promise<void>((resolve) => worker.on('exit', () => resolve()));
        worker.postMessage({ kind: 'shutdown' });
        const timeout = new Promise<void>((resolve) => setTimeout(resolve, deadlineMs).unref());
        await Promise.race([exited, timeout]);
        await worker.terminate();
    }

    private async call<K extends OperationName>(
        op: K,
        args: Parameters<SdkOperations[K]>,
    ): Promise<Result<ReturnType<SdkOperations[K]>>> {
        const started = await this.ensureStarted();
        if (!started.ok) return started;
        const worker = this.worker;
        if (!worker) return fail(hostError(op, 'SDK worker is not running'));

        const id = this.nextId++;
        const message: CallMessage<K> = { kind: 'call', id, op, args };
        return new Promise((resolve) => {
            const timer = setTimeout(() => this.onCallTimeout(id), this.callTimeoutMs);
            this.pending.set(id, { resolve: resolve as Pending['resolve'], timer, op });
            worker.postMessage(message as CallMessage);
        });
    }

    private async startWorker(): Promise<Result<{ version: string }>> {
        const wait = this.lastStart + this.restartBackoffMs - this.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        this.lastStart = this.now();

        const worker = this.options.createWorker(this.config);
        this.worker = worker;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                resolve(fail(hostError('start SDK worker', `no answer within ${this.readyTimeoutMs} ms`)));
                this.fatal('the SDK did not finish initialising');
            }, this.readyTimeoutMs);

            worker.on('message', (message) => {
                if (message.kind === 'ready') {
                    clearTimeout(timer);
                    if (!message.result.ok) this.discardWorker(worker);
                    resolve(message.result);
                    return;
                }
                this.onMessage(message);
            });
            worker.on('error', (error) => {
                this.options.console.error(`SDK worker error: ${error.message}`);
            });
            worker.on('exit', (code) => {
                clearTimeout(timer);
                if (this.worker !== worker) return;
                resolve(fail(hostError('start SDK worker', `worker exited with code ${code}`)));
                this.fatal(`SDK worker exited with code ${code}`);
            });
        });
    }

    private onMessage(message: WorkerMessage): void {
        switch (message.kind) {
            case 'result': {
                const pending = this.pending.get(message.id);
                if (!pending) return;
                clearTimeout(pending.timer);
                this.pending.delete(message.id);
                pending.resolve(message.result);
                return;
            }
            case 'alarm':
                this.alarms.emit(message);
                return;
            case 'exception':
                this.exceptions.emit(message);
                return;
            case 'voice-failure':
                this.voiceFailures.emit(message);
                return;
            case 'ready':
                return;
        }
    }

    private onCallTimeout(id: number): void {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.resolve(fail(hostError(pending.op, `no answer from the SDK within ${this.callTimeoutMs} ms`)));
        this.fatal(`${pending.op} did not return within ${this.callTimeoutMs} ms; the SDK looks stuck`);
    }

    /**
     * Stops using the SDK in this process: fails pending calls, tells listeners, tries a
     * short Logout/Cleanup, then reports onFatal. No new worker is started.
     */
    private fatal(reason: string): void {
        if (this.closed) return;
        this.closed = true;
        this.fatalReason = reason;
        const worker = this.worker;
        this.worker = undefined;
        this.starting = undefined;
        this.options.console.error(
            `HCNetSDK FAILURE: ${reason}. Trying to log out and clean up, then asking Scrypted to restart the plugin. ` +
                'The SDK is not re-initialised inside this process.',
        );
        this.failAll(reason);
        this.resets.emit(reason);
        const done = () => this.options.onFatal?.(reason);
        if (!worker) {
            done();
            return;
        }
        this.shutdownWorker(worker, this.options.fatalShutdownMs ?? 2000).then(done, done);
    }

    private discardWorker(worker: WorkerLike): void {
        if (this.worker === worker) {
            this.worker = undefined;
            this.starting = undefined;
        }
        void worker.terminate();
    }

    private failAll(reason: string): void {
        for (const [id, pending] of this.pending) {
            clearTimeout(pending.timer);
            pending.resolve(fail(hostError(pending.op, reason)));
            this.pending.delete(id);
        }
    }
}
