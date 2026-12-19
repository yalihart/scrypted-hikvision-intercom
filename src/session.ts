/**
 * DeviceSession: one SDK login per doorbell, shared by events, talk and control.
 *
 * - Logs in and opens the alarm channel; reconnects with exponential backoff
 *   (5 s doubling to 5 min) when the network or the SDK worker fails.
 * - Never retries a wrong password (error 1) or a locked account (153), so it can
 *   not lock the account. It waits for the user to fix the settings instead.
 * - withUser() runs an operation with the current userId and, if the device says the
 *   login is gone, logs in again once and retries.
 * - The SDK's own keep-alive (NET_DVR_SetReconnect) handles short network drops; the
 *   exception callback is only logged.
 */

import { describeError, hostError, fail, type Result, type SdkError } from './sdk/errors';
import { ExceptionType } from './sdk/constants';
import type { SdkHost } from './sdk/host';
import type { AlarmMessage, LoginResult } from './sdk/protocol';
import type { DeviceInfo, LoginParams } from './sdk/structs';

export type SessionState = 'idle' | 'connecting' | 'connected' | 'retrying' | 'auth-failed' | 'stopped';

export interface SessionStatus {
    state: SessionState;
    /** The last failure, ready for the console or settings UI. Never contains credentials. */
    lastError?: string;
    device?: DeviceInfo;
    /** Epoch ms of the next reconnect attempt while retrying. */
    nextRetryAt?: number;
}

export interface SessionTimers {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
    now(): number;
}

export interface SessionOptions {
    /**
     * Runs after each successful login and before the alarm channel is armed, with the new
     * userId. The doorbell uses it to read the device clock before replayed events arrive.
     * Errors are logged and ignored.
     */
    beforeArm?: (userId: number) => Promise<void>;
    /**
     * Runs synchronously as soon as the alarm channel is armed, before any alarm for this
     * login can be delivered. The doorbell starts its replay window here.
     */
    afterArm?: (userId: number) => void;
    minBackoffMs?: number;
    maxBackoffMs?: number;
    timers?: SessionTimers;
}

type SessionConsole = Pick<Console, 'info' | 'warn' | 'error' | 'debug'>;

const defaultTimers: SessionTimers = {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    now: () => Date.now(),
};

const EXCEPTION_NAMES: Record<number, string> = {
    [ExceptionType.Alarm]: 'alarm channel dropped',
    [ExceptionType.AlarmReconnect]: 'alarm channel reconnected',
    [ExceptionType.Relogin]: 'login lost, SDK is logging in again',
    [ExceptionType.ReloginSuccess]: 'SDK logged in again',
    [ExceptionType.AudioExchange]: 'talk link dropped',
};

/** Manages the login and alarm channel for one doorbell. */
export class DeviceSession {
    private state: SessionState = 'idle';
    private lastError: string | undefined;
    private login: LoginResult | undefined;
    private alarmHandle: number | undefined;
    private connecting: Promise<Result<number>> | undefined;
    private retryTimer: unknown;
    private nextRetryAt: number | undefined;
    private backoffMs: number;
    private readonly minBackoffMs: number;
    private readonly maxBackoffMs: number;
    private readonly timers: SessionTimers;
    private readonly alarmListeners = new Set<(alarm: AlarmMessage) => void>();
    private readonly stateListeners = new Set<(status: SessionStatus) => void>();
    private readonly rearmListeners = new Set<() => void>();
    private readonly beforeArm: SessionOptions['beforeArm'];
    private readonly afterArm: SessionOptions['afterArm'];
    private readonly unsubscribe: Array<() => void> = [];

    constructor(
        private readonly host: SdkHost,
        private config: LoginParams,
        private readonly console: SessionConsole,
        options: SessionOptions = {},
    ) {
        this.minBackoffMs = options.minBackoffMs ?? 5_000;
        this.maxBackoffMs = options.maxBackoffMs ?? 300_000;
        this.backoffMs = this.minBackoffMs;
        this.timers = options.timers ?? defaultTimers;
        this.beforeArm = options.beforeArm;
        this.afterArm = options.afterArm;
        this.unsubscribe.push(
            host.onAlarm((alarm) => this.deliverAlarm(alarm)),
            host.onException((exception) => {
                if (exception.userId !== this.login?.userId) return;
                const name = EXCEPTION_NAMES[exception.type] ?? `exception 0x${exception.type.toString(16)}`;
                this.console.info(`SDK: ${name}`);
                // The SDK re-armed the alarm channel on its own; the station may replay again.
                if (exception.type === ExceptionType.AlarmReconnect)
                    for (const listener of this.rearmListeners) listener();
            }),
            host.onReset((reason) => this.onHostReset(reason)),
        );
    }

    /** Current state, for logs and the settings UI. */
    get status(): SessionStatus {
        return {
            state: this.state,
            lastError: this.lastError,
            device: this.login?.device,
            nextRetryAt: this.nextRetryAt,
        };
    }

    /** The current userId, if logged in. */
    get userId(): number | undefined {
        return this.login?.userId;
    }

    /** Subscribes to alarms from this doorbell only. */
    onAlarm(listener: (alarm: AlarmMessage) => void): () => void {
        this.alarmListeners.add(listener);
        return () => this.alarmListeners.delete(listener);
    }

    /** Subscribes to the SDK re-arming the alarm channel by itself after a network drop. */
    onAlarmRearmed(listener: () => void): () => void {
        this.rearmListeners.add(listener);
        return () => this.rearmListeners.delete(listener);
    }

    /** Subscribes to state changes. */
    onStateChange(listener: (status: SessionStatus) => void): () => void {
        this.stateListeners.add(listener);
        return () => this.stateListeners.delete(listener);
    }

    /** Starts connecting in the background. */
    start(): void {
        if (this.state === 'stopped') return;
        void this.connect();
    }

    /** Replaces the login settings and reconnects. Clears an auth failure. */
    async updateConfig(config: LoginParams): Promise<void> {
        await this.disconnect();
        this.config = config;
        this.backoffMs = this.minBackoffMs;
        this.setState('idle');
        this.start();
    }

    /**
     * Runs one SDK operation with the current userId. Connects first if needed.
     * If the device reports that the login is gone, logs in again once and retries.
     */
    async withUser<T>(operation: (userId: number) => Promise<Result<T>>): Promise<Result<T>> {
        const first = await this.ensureConnected();
        if (!first.ok) return first;
        const result = await operation(first.value);
        if (result.ok || result.error.kind !== 'session') return result;

        this.console.warn(`${describeError(result.error)}; logging in again`);
        await this.dropLogin();
        const second = await this.ensureConnected();
        if (!second.ok) return second;
        return operation(second.value);
    }

    /** Closes the alarm channel and logs out (in that order). The session stays stopped. */
    async stop(): Promise<void> {
        this.setState('stopped');
        for (const off of this.unsubscribe.splice(0)) off();
        await this.disconnect();
    }

    private ensureConnected(): Promise<Result<number>> {
        if (this.login) return Promise.resolve({ ok: true, value: this.login.userId });
        if (this.state === 'auth-failed') {
            return Promise.resolve(fail(hostError('login', this.lastError ?? 'check the username and password')));
        }
        if (this.state === 'stopped') return Promise.resolve(fail(hostError('login', 'session stopped')));
        return this.connect();
    }

    /** Single-flight login + arm. */
    private connect(): Promise<Result<number>> {
        if (!this.connecting) {
            this.connecting = this.connectOnce().finally(() => {
                this.connecting = undefined;
            });
        }
        return this.connecting;
    }

    private async connectOnce(): Promise<Result<number>> {
        this.cancelRetry();
        this.setState('connecting');
        const login = await this.host.login(this.config);
        if (this.state === 'stopped') {
            if (login.ok) await this.host.logout(login.value.userId);
            return fail(hostError('login', 'session stopped'));
        }
        if (!login.ok) return this.onConnectFailed(login.error);

        if (this.beforeArm) {
            await this.beforeArm(login.value.userId).catch((e) =>
                this.console.warn(`Preparing to arm failed: ${e instanceof Error ? e.message : String(e)}`),
            );
        }
        if (this.isStopped()) {
            await this.host.logout(login.value.userId);
            return fail(hostError('login', 'session stopped'));
        }
        const armed = await this.host.armAlarms(login.value.userId);
        if (!armed.ok) {
            await this.host.logout(login.value.userId);
            return this.onConnectFailed(armed.error);
        }
        this.login = login.value;
        this.alarmHandle = armed.value;
        try {
            this.afterArm?.(login.value.userId);
        } catch (e) {
            this.console.warn(`After-arm step failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        this.backoffMs = this.minBackoffMs;
        this.lastError = undefined;
        this.console.info(`Connected to ${login.value.device.serialNumber || 'doorbell'} over the SDK; events armed`);
        this.setState('connected');
        return { ok: true, value: login.value.userId };
    }

    private onConnectFailed(error: SdkError): Result<number> {
        this.lastError = describeError(error);
        if (error.kind === 'auth') {
            // Retrying a bad password would lock the account on the doorbell.
            this.console.error(`${this.lastError}. Not retrying until the settings change.`);
            this.setState('auth-failed');
            return fail(error);
        }
        this.scheduleRetry();
        this.console.warn(`${this.lastError}. Retrying in ${Math.round(this.backoffMs / 1000)} s.`);
        this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
        return fail(error);
    }

    private scheduleRetry(): void {
        this.cancelRetry();
        this.nextRetryAt = this.timers.now() + this.backoffMs;
        this.setState('retrying');
        this.retryTimer = this.timers.setTimeout(() => {
            this.retryTimer = undefined;
            this.nextRetryAt = undefined;
            void this.connect();
        }, this.backoffMs);
    }

    /** A method rather than a field read, so TypeScript does not narrow it across awaits. */
    private isStopped(): boolean {
        return this.state === 'stopped';
    }

    private cancelRetry(): void {
        if (this.retryTimer !== undefined) this.timers.clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.nextRetryAt = undefined;
    }

    private deliverAlarm(alarm: AlarmMessage): void {
        // userId -1 means the SDK did not say which login the alarm belongs to.
        if (!this.login || (alarm.userId !== -1 && alarm.userId !== this.login.userId)) return;
        for (const listener of this.alarmListeners) listener(alarm);
    }

    private onHostReset(reason: string): void {
        if (this.state === 'stopped') return;
        // The worker is gone, so every handle is already invalid: forget them without calling the SDK.
        this.login = undefined;
        this.alarmHandle = undefined;
        this.lastError = reason;
        this.backoffMs = this.minBackoffMs;
        this.scheduleRetry();
    }

    private async dropLogin(): Promise<void> {
        const login = this.login;
        const alarmHandle = this.alarmHandle;
        this.login = undefined;
        this.alarmHandle = undefined;
        if (alarmHandle !== undefined) await this.host.disarmAlarms(alarmHandle);
        if (login) await this.host.logout(login.userId);
    }

    private async disconnect(): Promise<void> {
        this.cancelRetry();
        await this.connecting?.catch(() => undefined);
        await this.dropLogin();
    }

    private setState(state: SessionState): void {
        if (this.state === 'stopped' && state !== 'stopped') return;
        this.state = state;
        const status = this.status;
        for (const listener of this.stateListeners) listener(status);
    }
}
