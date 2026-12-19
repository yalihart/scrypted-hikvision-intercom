/**
 * The doorbell device: RTSP video, SDK snapshots, SDK two-way talk, ring and motion
 * from the SDK alarm channel, indoor SIP emulation, a local HTTP API, reboot, and
 * the lock / contact / tamper child devices.
 */

import sdk, {
    BinarySensor,
    Camera,
    DeviceProvider,
    FFmpegInput,
    Intercom,
    MediaObject,
    MediaStreamUrl,
    MotionSensor,
    Readme,
    Reboot,
    RequestMediaStreamOptions,
    ResponseMediaStreamOptions,
    ResponsePictureOptions,
    ScryptedDeviceBase,
    ScryptedInterface,
    ScryptedMimeTypes,
    Setting,
    Settings,
    SettingValue,
    VideoCamera,
} from '@scrypted/sdk';
import { CALL_SIGNAL_CODES, CallControl } from './call-control';
import { runHangup, type HangupOptions, type HangupResult, type HangupStep } from './call-hangup';
import { DeviceChildren, resolveDoorRange } from './children';
import { DoorController } from './door';
import { EventLog, type LocalEvent, type LocalEventType } from './event-log';
import { decodeAlarm, MotionTracker, RingTracker, ReplayGuard, type DoorbellEvent } from './events';
import { IndoorEmulation } from './indoor-emulation';
import { sipTalkAction, sipViewAction } from './sip/answer-trigger';
import { IntercomHangupGate } from './sip/view-hangup';
import { SipCallSession, type SipCallHangupReason } from './sip/call-session';
import { videoStreamOptionsChanged } from './sip/playback-stream';
import { HttpIsapiTransport } from './isapi-http';
import { createIsapiTransport, isIsapiTransportAvailable, wrapIsapiTransport } from './isapi-transport';
import { DEVICE_TIME_REQUEST, IsapiTunnel, parseLocalTime, type IsapiTransport } from './isapi-tunnel';
import { apiError } from './local-api/errors';
import { RtspMediaHub } from './local-api/media-hub';
import { defaultLocalApiUiRoot, LocalApiServer, resolveApiBindAddress } from './local-api/server';
import { apiTalkOwner, sessionIdFromTalkOwner, TalkArbiter } from './local-api/talk-arbiter';
import { resolveTlsMaterial } from './local-api/tls';
import { WebRtcSessionManager } from './local-api/webrtc';
import { isTokenSettingKey, putTokenSetting, tokenSettings } from './local-api/settings-ui';
import { TokenStore } from './local-api/tokens';
import type {
    ApiActor,
    CallActionResult,
    LocalApiBackend,
    StatusResponse,
    StreamInfo,
    TalkStatus,
    WebRtcVideoStream,
} from './local-api/types';
import { PLUGIN_VERSION } from './plugin-version';
import { readReadme } from './readme';
import { describeError, fail, hostError, unwrap, type Result } from './sdk/errors';
import type { SdkHost } from './sdk/host';
import type { AlarmMessage } from './sdk/protocol';
import { DeviceSession } from './session';
import {
    ANSWER_MODE_SDK,
    CALL_AUDIO_PATH_SDK,
    doorbellSettings,
    INDOOR_KEYS,
    ISAPI_TRANSPORT_KEYS,
    isPasswordPlaceholder,
    LOCAL_API_KEYS,
    LOGIN_KEYS,
    PASSWORD_KEYS,
    migrateDoorbellDefaults,
    readDoorbellConfig,
    serializeSetting,
    SettingKey,
    type DoorbellConfig,
} from './settings';
import { rtspUrl, rtspUrlWithoutCredentials, streamOptions } from './streams';
import { pickContactAddress } from './sip/ua';
import {
    createPushAudioSource,
    ffmpegTalkArguments,
    spawnFfmpegAudio,
    TalkSession,
    type PushAudioSource,
} from './talk';

const { mediaManager } = sdk;

/** The voice talk channel. Channel 1 is the one proven on the KV9503. */
const TALK_CHANNEL = 1;

/** What the doorbell needs from the plugin. */
export interface DoorbellEnvironment {
    /** The shared SDK host, or undefined when no usable SDK was found. */
    host: SdkHost | undefined;
    /** One line describing the SDK (version and folder, or why it is missing). */
    sdkStatus(): string;
}

/** How often call status is polled when not talking. */
export const CALL_STATUS_POLL_MS = 1000;
/** During talk: a slower poll with a short ISAPI timeout (see callStatusPollPlan). */
export const TALK_POLL_MS = 2000;
export const TALK_POLL_TIMEOUT_MS = 800;
/** During talk, after a poll failed or timed out. */
export const TALK_POLL_BACKOFF_MS = 10_000;

/** When and how to poll call status, or undefined for "do not poll now". */
export interface PollPlan {
    intervalMs: number;
    timeoutMs?: number;
}

/**
 * Call status keeps being polled during talk, so a hang-up at the station clears HomeKit's
 * ringing state and a new ring is still seen. Each poll is a synchronous ISAPI call in the
 * SDK worker, which also runs the 20 ms talk clock, so during talk the poll runs every 2 s
 * with an 800 ms timeout (a normal poll takes about 10 ms; a stall over 200 ms is skipped by
 * the talk clock, never burst), and after a failed poll only every 10 s.
 */
export function callStatusPollPlan(
    sessionState: string | undefined,
    talking: boolean,
    lastTalkPollFailed: boolean,
): PollPlan | undefined {
    if (sessionState !== 'connected') return undefined;
    if (!talking) return { intervalMs: CALL_STATUS_POLL_MS };
    return { intervalMs: lastTalkPollFailed ? TALK_POLL_BACKOFF_MS : TALK_POLL_MS, timeoutMs: TALK_POLL_TIMEOUT_MS };
}

export class HikvisionSdkDoorbell
    extends ScryptedDeviceBase
    implements VideoCamera, Camera, Intercom, BinarySensor, MotionSensor, Reboot, Readme, Settings, DeviceProvider
{
    static readonly deviceInterfaces = [
        ScryptedInterface.VideoCamera,
        ScryptedInterface.Camera,
        ScryptedInterface.Intercom,
        ScryptedInterface.BinarySensor,
        ScryptedInterface.MotionSensor,
        ScryptedInterface.Reboot,
        ScryptedInterface.Readme,
        ScryptedInterface.Settings,
        ScryptedInterface.DeviceProvider,
    ];

    private session: DeviceSession | undefined;
    private tunnel: IsapiTunnel;
    private readonly door: DoorController;
    private readonly calls: CallControl;
    private readonly talk: TalkSession;
    private readonly children: DeviceChildren;
    private readonly motion: MotionTracker;
    private readonly ring: RingTracker;
    private readonly replayGuard = new ReplayGuard();
    private pollTimer: NodeJS.Timeout | undefined;
    private answeredForTalk = false;
    private readonly sipCall = new SipCallSession({
        hangup: (reason) => this.hangupSipCall(reason),
    });
    private callView: { close: () => void } | undefined;
    /** Last VideoCamera options snapshot; used to skip no-op prebuffer refreshes. */
    private lastVideoStreamOptions: ResponseMediaStreamOptions[] | undefined;
    private readonly intercomHangup = new IntercomHangupGate();

    private readonly unsubscribe: Array<() => void> = [];
    private readonly tokens: TokenStore;
    private readonly eventLog: EventLog;
    private indoor: IndoorEmulation | undefined;
    private api: LocalApiServer | undefined;
    private webrtc: WebRtcSessionManager | undefined;
    private readonly webrtcCallViews = new Map<string, { close: () => void }>();
    private apiPushSource: { sessionId: string; source: PushAudioSource } | undefined;
    private readonly talkArbiter: TalkArbiter;
    private sipRinging = false;

    constructor(
        nativeId: string,
        private readonly env: DoorbellEnvironment,
    ) {
        super(nativeId);
        migrateDoorbellDefaults(this.storage);
        this.binaryState = false;
        this.motionDetected = false;

        this.tokens = new TokenStore(this.storage);
        this.eventLog = new EventLog(this.storage, {
            size: this.config.eventLogSize,
            persist: this.config.eventLogPersist,
        });
        this.talkArbiter = new TalkArbiter({
            onChange: (status, reason) => {
                this.api?.publish(
                    this.eventLog.append({
                        type: 'talk',
                        talkOwner: status.owner,
                        talkRoute: status.route,
                        message: reason,
                    }),
                );
            },
            onPreempted: (sessionId) => {
                this.webrtc?.muteSession(sessionId);
                if (this.apiPushSource?.sessionId === sessionId) {
                    const prev = this.apiPushSource;
                    this.apiPushSource = undefined;
                    prev.source.stop();
                }
            },
            onExpired: (sessionId) => {
                this.webrtc?.muteSession(sessionId);
                if (this.apiPushSource?.sessionId === sessionId) {
                    const prev = this.apiPushSource;
                    this.apiPushSource = undefined;
                    prev.source.stop();
                    void this.talk.stop('API talk lease expired');
                } else if (this.indoor?.callState === 'onCall' && this.config.callAudioPath !== CALL_AUDIO_PATH_SDK) {
                    this.sipCall.mute();
                }
            },
        });
        this.tunnel = new IsapiTunnel(this.createIsapiTransport());
        this.door = new DoorController({
            controlGateway: (lockIndex, command) =>
                this.withSdk((host, userId) => host.controlGateway(userId, lockIndex, command)),
            isapiPut: (path, body) => this.tunnel.put(path, body),
            readCapabilities: () => this.tunnel.doorCapabilities(),
            console: this.console,
        });
        this.calls = new CallControl({
            getCallStatus: () => this.tunnel.callStatus(),
            sendCallSignal: (cmd) =>
                this.withSdk((host, userId) => host.sendCallSignal(userId, CALL_SIGNAL_CODES[cmd])),
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            console: this.console,
        });
        this.talk = new TalkSession(
            {
                getEncoding: () => this.withSdk((host, userId) => host.getAudioEncoding(userId)),
                start: () => this.withSdk((host, userId) => host.startVoice(userId, TALK_CHANNEL)),
                queue: (handle, audio) => void this.env.host?.queueVoice(handle, audio),
                // Stopping must not log in again just to close a handle, so it bypasses the session.
                stop: (handle) =>
                    this.env.host?.stopVoice(handle) ?? Promise.resolve(fail(hostError('stopVoice', 'no SDK host'))),
            },
            this.console,
        );
        this.children = new DeviceChildren(this.nativeId!, this.storage, this.console, {
            controlDoor: (doorNo, action) => this.door.control(doorNo, action),
        });
        this.motion = new MotionTracker(
            () => ({ pingsNeeded: this.config.motionPings, timeoutMs: this.config.motionTimeoutSeconds * 1000 }),
            (active) => (this.motionDetected = active),
        );
        this.ring = new RingTracker((ringing) => (this.binaryState = ringing));

        if (env.host) {
            this.unsubscribe.push(
                env.host.onVoiceFailure((failure) => {
                    this.console.warn(`Talk link failing (SDK error ${failure.stats.lastErrorCode}); stopping talk`);
                    void this.talk.stop('voice link failing');
                }),
            );
        }
        this.startSession();
        void this.startIndoor();
        void this.startLocalApi();
    }

    private get config(): DoorbellConfig {
        return readDoorbellConfig(this.storage);
    }

    /** Runs an SDK call with this doorbell's login (connecting first if needed). */
    private withSdk<T>(call: (host: SdkHost, userId: number) => Promise<Result<T>>): Promise<Result<T>> {
        const host = this.env.host;
        const session = this.session;
        if (!host || !session) return Promise.resolve(fail(hostError('SDK', this.env.sdkStatus())));
        return session.withUser((userId) => call(host, userId));
    }

    private createIsapiTransport(): IsapiTransport {
        const config = this.config;
        const sdk = wrapIsapiTransport((request) => this.withSdk((host, userId) => host.isapi(userId, request)));
        const http = config.ip
            ? new HttpIsapiTransport({
                  host: config.ip,
                  port: config.isapiHttpPort,
                  username: config.username,
                  password: config.password,
                  allowBasic: config.isapiAllowBasicHttp,
              })
            : undefined;
        return createIsapiTransport(config.isapiTransport, sdk, http);
    }

    private startSession(): void {
        const host = this.env.host;
        const config = this.config;
        if (!host || !config.ip) return;
        const session = new DeviceSession(
            host,
            { address: config.ip, port: config.sdkPort, username: config.username, password: config.password },
            this.console,
            {
                beforeArm: (userId) => this.prepareForArm(host, userId),
                // The replay window starts when arming completes, not before the clock read.
                afterArm: () => this.replayGuard.open(),
            },
        );
        session.onAlarmRearmed(() => void this.reopenReplayWindow());
        this.session = session;
        session.onAlarm((alarm) => this.onAlarm(alarm));
        session.onStateChange((status) => {
            if (status.state === 'connected') {
                this.onConnected().catch((e) => this.console.warn(`Could not update child devices: ${String(e)}`));
            }
            void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
        });
        session.start();
        this.updateCallStatusPolling();
    }

    /**
     * Called between login and arming: opens the replay window and reads the device clock,
     * so the very first replayed event is already judged with the right clock and zone.
     */
    private async prepareForArm(host: SdkHost, userId: number): Promise<void> {
        const response = await host.isapi(userId, DEVICE_TIME_REQUEST);
        this.applyDeviceClock(response.ok ? parseLocalTime(response.value.body) : undefined);
    }

    /**
     * The SDK re-armed by itself after a drop. Arming is already complete, so the window
     * opens now; the last good clock stays in use until the new read succeeds.
     */
    private async reopenReplayWindow(): Promise<void> {
        this.replayGuard.open();
        const response = await this.withSdk((host, userId) => host.isapi(userId, DEVICE_TIME_REQUEST));
        this.applyDeviceClock(response.ok ? parseLocalTime(response.value.body) : undefined);
    }

    private applyDeviceClock(localTime: string | undefined): void {
        if (this.replayGuard.setDeviceClock(localTime)) return;
        this.console.warn(
            this.replayGuard.hasClock
                ? 'Could not read the doorbell clock; using the last good reading'
                : 'Could not read the doorbell clock; ignoring all events for 15 s after arming',
        );
    }

    private async onConnected(): Promise<void> {
        const doors = await this.door.doors();
        const range = resolveDoorRange(doors.doorMin, doors.doorMax, this.config.lockCount);
        await this.children.sync(this.config.providedDevices, range.doorMin, range.doorMax);
    }

    private onAlarm(alarm: AlarmMessage): void {
        const config = this.config;
        const decoded = decodeAlarm(
            alarm.command,
            alarm.bytes,
            {
                genericAsMotion: config.genericAsMotion,
                genericDeviceName: config.genericDeviceName,
            },
            alarm.picture,
        );
        const verdict = decoded.event ? this.replayGuard.check(decoded.time) : 'accept';
        if (verdict !== 'accept') {
            this.console.info(
                `Ignored ${verdict === 'replayed' ? 'replayed' : 'possibly replayed'} event: ${decoded.description}`,
            );
            return;
        }
        if (decoded.event) this.console.info(decoded.description);
        else if (config.debug) this.console.debug(decoded.description);
        if (decoded.event) this.onEvent(decoded.event, decoded.picture, decoded.time);
    }

    private onEvent(
        event: DoorbellEvent,
        picture?: Uint8Array,
        time?: { year: number; month: number; day: number; hour: number; minute: number; second: number },
    ): void {
        switch (event.kind) {
            case 'motion':
                this.motion.motion();
                break;
            case 'ring':
                if (this.config.alarmRing) this.ring.set(true);
                break;
            case 'ring-ended':
                if (this.config.alarmRing && !this.sipRinging) this.ring.set(false);
                break;
            case 'tamper':
                void this.children.tamper()?.turnOn();
                break;
            case 'unlocked':
                this.children.lock(event.doorNo)?.onUnlocked();
                if (this.ring.isRinging) void this.endCallOnDoorOpen();
                break;
            case 'locked':
                this.children.lock(event.doorNo)?.onLocked();
                break;
            case 'door-opened':
            case 'door-forced':
            case 'door-not-closed':
                this.children.lock(event.doorNo)?.onDoorOpened();
                this.children.entry(event.doorNo)?.setOpen(true);
                break;
            case 'door-closed':
                this.children.lock(event.doorNo)?.onDoorClosed();
                this.children.entry(event.doorNo)?.setOpen(false);
                break;
            case 'door-command':
                this.children.lock(event.doorNo)?.noteCommand(event.command);
                break;
            case 'access-denied':
                break;
        }
        this.recordAndPublish(event, picture, time);
    }

    private recordAndPublish(
        event: DoorbellEvent,
        picture?: Uint8Array,
        time?: { year: number; month: number; day: number; hour: number; minute: number; second: number },
    ): void {
        const local = toLocalEvent(event, time);
        if (!local) return;
        const stored = this.eventLog.append({ ...local, pictureBytes: picture });
        this.api?.publish(stored);
        if (this.config.publishAccessEvents) {
            void this.onDeviceEvent('HikvisionAccessEvent' as ScryptedInterface, stored);
        }
    }

    private publishSipEvent(
        type: LocalEventType,
        message?: string,
        extra: { hangupMethod?: string; outcome?: string; verified?: boolean } = {},
    ): void {
        const stored = this.eventLog.append({ type, message, ...extra });
        this.api?.publish(stored);
    }

    /** The visitor was let in while the station rang: stop the ring on the station too. */
    private async endCallOnDoorOpen(): Promise<void> {
        await this.robustHangup().catch((e) => this.console.warn(`Hang-up after door open failed: ${String(e)}`));
    }

    private updateCallStatusPolling(): void {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
        if (!this.config.pollCallStatus || !this.session) return;
        let busy = false;
        let lastPollAt = -Infinity;
        let talkPollFailed = false;
        this.pollTimer = setInterval(async () => {
            const talking = this.talk.active;
            if (!talking) talkPollFailed = false;
            const plan = callStatusPollPlan(this.session?.status.state, talking, talkPollFailed);
            // The timer ticks every second; slower plans skip ticks (with 50 ms of slack).
            if (busy || !plan || Date.now() - lastPollAt < plan.intervalMs - 50) return;
            busy = true;
            lastPollAt = Date.now();
            try {
                const state = await this.tunnel.callStatus(plan.timeoutMs);
                if (talking) talkPollFailed = state === 'unknown';
                if (state === 'ring') this.ring.set(true);
                else if (state !== 'unknown' && !this.sipRinging) this.ring.set(false);
            } finally {
                busy = false;
            }
        }, CALL_STATUS_POLL_MS);
    }

    private async startIndoor(): Promise<void> {
        const config = this.config.indoor;
        if (!config.enabled) {
            await this.indoor?.stop();
            this.indoor = undefined;
            this.sipRinging = false;
            this.endSipCall();
            return;
        }
        if (!this.indoor) {
            this.indoor = new IndoorEmulation(config, {
                ffmpegPath: () => mediaManager.getFFmpegPath(),
                logger: {
                    info: (m) => this.console.info(m),
                    warn: (m) => this.console.warn(m),
                    debug: (m) => {
                        if (this.config.debug) this.console.debug(m);
                    },
                },
                sipMedia: () => ({
                    codec: this.config.sipCodec,
                    ptimeMs: this.config.sipPtimeMs,
                    rtcpEnabled: this.config.sipRtcpEnabled,
                    learnSource: this.config.sipLearnSource,
                }),
            });
            this.unsubscribe.push(
                this.indoor.onEvent((event) => {
                    if (event === 'ring') {
                        this.sipRinging = true;
                        if (this.config.sipRing) this.ring.set(true);
                        this.publishSipEvent('ring');
                    } else if (event === 'cleared') {
                        this.sipRinging = false;
                        if (this.config.sipRing) this.ring.set(false);
                        this.endSipCall();
                        this.publishSipEvent('cancel');
                    } else if (event === 'answered') {
                        this.publishSipEvent('answered');
                    } else if (event === 'hangup') {
                        this.sipRinging = false;
                        if (this.config.sipRing) this.ring.set(false);
                        this.endSipCall();
                        this.publishSipEvent('hangup');
                    } else if (event === 'registered' || event === 'registration-failed' || event === 'unregistered') {
                        this.publishSipEvent('registration', event);
                        void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
                    }
                }),
            );
        }
        await this.indoor.start(config).catch((e) => this.console.warn(`Indoor SIP failed to start: ${String(e)}`));
    }

    private resolveLocalApiBind(config = this.config): string {
        return resolveApiBindAddress(config.localApiExpose, config.indoor.contactAddress, (preferred) =>
            pickContactAddress(preferred, {
                storedIpv4: this.storage.getItem(SettingKey.LocalApiBindAddress) ?? undefined,
            }),
        );
    }

    private async startLocalApi(): Promise<void> {
        this.talkArbiter.stop();
        await this.webrtc?.closeAll().catch(() => undefined);
        await this.api?.stop().catch(() => undefined);
        this.api = undefined;
        await this.webrtc?.closeAll().catch(() => undefined);
        this.webrtc = undefined;
        const config = this.config;
        if (!config.localApiEnabled) return;
        const bindAddress = this.resolveLocalApiBind(config);
        if (config.localApiExpose && bindAddress === '0.0.0.0') {
            this.console.warn(
                'Local API: no LAN IPv4 was found; listening on 0.0.0.0 (all interfaces). Token auth is still required.',
            );
        }
        let tls: { cert: string; key: string; fingerprintSha256?: string } | undefined;
        if (config.localApiTlsEnabled) {
            try {
                const material = resolveTlsMaterial({
                    enabled: true,
                    certPath: config.localApiTlsCertPath,
                    keyPath: config.localApiTlsKeyPath,
                    lanIp: bindAddress,
                    allowedHosts: config.localApiAllowedHosts,
                    storage: this.storage,
                });
                if (material) {
                    tls = {
                        cert: material.cert,
                        key: material.key,
                        fingerprintSha256: material.fingerprintSha256,
                    };
                    this.console.info(
                        `Local API TLS enabled (${material.source} cert, SHA-256 ${material.fingerprintSha256})`,
                    );
                }
            } catch (e) {
                this.console.warn(`Local API TLS setup failed: ${String(e)}`);
                void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
                return;
            }
        }
        const hub = new RtspMediaHub({
            resolveUrl: (stream) => this.resolveMediaHubUrl(stream),
            ffmpegPath: () => mediaManager.getFFmpegPath(),
            logger: { info: (m) => this.console.info(m), warn: (m) => this.console.warn(m) },
        });
        this.webrtc = new WebRtcSessionManager({
            hub,
            ffmpegPath: () => mediaManager.getFFmpegPath(),
            logger: { info: (m) => this.console.info(m), warn: (m) => this.console.warn(m) },
            icePortRange: [config.localApiWebRtcPortMin, config.localApiWebRtcPortMax],
            talk: {
                beginTalk: (sessionId, actor) => this.beginApiTalk(sessionId, actor),
                onUplinkPcmu: (sessionId, chunk) => this.handleApiUplinkPcmu(sessionId, chunk),
                endTalk: (sessionId, reason) => this.endApiTalk(sessionId, reason),
                talkStatus: () => this.talkArbiter.status(),
                onSessionOpened: (sessionId) => {
                    if (this.sipCall.isActive && !this.webrtcCallViews.has(sessionId)) {
                        this.webrtcCallViews.set(sessionId, this.sipCall.streamOpened());
                    }
                },
                onSessionClosed: (sessionId) => {
                    const view = this.webrtcCallViews.get(sessionId);
                    if (view) {
                        this.webrtcCallViews.delete(sessionId);
                        view.close();
                    }
                },
            },
        });
        const server = new LocalApiServer({
            bindAddress,
            port: config.localApiPort,
            allowLoopback: config.localApiAllowLoopback,
            allowedHosts: config.localApiAllowedHosts,
            corsOrigins: config.localApiCorsOrigins,
            tokens: this.tokens,
            events: this.eventLog,
            backend: this.localApiBackend(),
            logger: { info: (m) => this.console.info(m), warn: (m) => this.console.warn(m) },
            version: PLUGIN_VERSION,
            uiRoot: defaultLocalApiUiRoot(),
            tls,
        });
        try {
            await server.start();
            this.api = server;
        } catch (e) {
            this.console.warn(`Local API failed to start: ${String(e)}`);
        }
        void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
    }

    private localApiBackend(): LocalApiBackend {
        return {
            status: () => this.apiStatus(),
            answer: () => this.apiCall('answer'),
            reject: () => this.apiCall('reject'),
            hangup: () => this.apiCall('hangup'),
            unlock: (id, _confirm, actor) => this.apiUnlock(id, actor),
            snapshot: async () =>
                Buffer.from(
                    unwrap(await this.withSdk((host, userId) => host.captureJpeg(userId, this.config.channel))),
                ),
            streamInfo: () => this.apiStreamInfo(),
            createWebRtcSession: (request, context) => {
                if (!this.webrtc) throw apiError(503, 'media_unavailable', 'WebRTC media relay is not available');
                return this.webrtc.createSession(request, context);
            },
            deleteWebRtcSession: (id, context) => {
                if (!this.webrtc) throw apiError(404, 'not_found', 'WebRTC session not found');
                return this.webrtc.deleteSession(id, context);
            },
            closeWebRtcSessionsForToken: (tokenId) => this.webrtc?.closeSessionsForToken(tokenId),
            closeAllWebRtcSessions: () => this.webrtc?.closeAll(),
        };
    }

    private apiStatus(): StatusResponse {
        const config = this.config;
        const locks = [];
        for (let doorNo = 1; doorNo <= 16; doorNo++) {
            const lock = this.children.lock(doorNo);
            if (!lock) continue;
            locks.push({ id: String(doorNo), name: lock.name || `Door ${doorNo}`, state: lock.lockState });
        }
        return {
            ok: true,
            registration: {
                state: this.indoor?.registerState ?? 'idle',
                number: config.indoor.enabled ? config.indoor.number : undefined,
            },
            call: { state: this.indoor?.callState ?? (this.ring.isRinging ? 'ring' : 'idle') },
            talk: this.talkArbiter.status(),
            locks,
            api: {
                bindAddress: this.api?.bindAddress ?? this.resolveLocalApiBind(config),
                port: this.api?.port ?? config.localApiPort,
                tls: this.api?.tlsEnabled ?? config.localApiTlsEnabled,
                certFingerprint: this.api?.certFingerprint,
            },
        };
    }

    private async apiCall(action: 'answer' | 'reject' | 'hangup'): Promise<CallActionResult> {
        if (action === 'hangup') return this.apiHangup();
        const indoor = this.indoor;
        const state = indoor?.callState ?? (this.ring.isRinging ? 'ring' : 'idle');
        if (action === 'answer' && state === 'onCall') return { ok: true, state: 'onCall', idempotent: true };
        if (state === 'idle') throw apiError(409, 'no_call', 'No call is in progress');
        if (indoor && indoor.callState !== 'idle') {
            await indoor[action]();
            this.ring.set(false);
            this.sipRinging = false;
            if (action === 'answer') {
                this.beginSipCall();
                this.refreshVideoStream();
            }
            return {
                ok: true,
                state: indoor.callState,
                audio: action === 'answer' ? indoor.lastAnswerAudio : undefined,
            };
        }
        if (action === 'answer') {
            const result = await this.calls.signal('answer');
            if (result.ok) this.ring.set(false);
            return { ok: true, state: 'onCall' };
        }
        await this.calls.signal('cancel');
        this.ring.set(false);
        return { ok: true, state: 'idle' };
    }

    private async apiHangup(): Promise<CallActionResult> {
        const local = this.indoor?.callState ?? (this.ring.isRinging ? 'ring' : 'idle');
        const status = await this.tunnel.callStatus().catch(() => 'unknown' as const);
        if (local === 'idle' && !this.ring.isRinging && status === 'idle') {
            throw apiError(409, 'no_call', 'No call is in progress');
        }
        const result = await this.robustHangup();
        return { ok: true, state: 'idle', method: result.method, verified: result.verified, steps: result.steps };
    }

    private hangupOptions(): HangupOptions {
        const config = this.config;
        return {
            order: config.hangupOrder,
            sipTimeoutMs: config.hangupSipTimeoutMs,
            verifyTimeoutMs: config.hangupVerifyTimeoutMs,
            verifyPollMs: config.hangupVerifyPollMs,
            attempts: config.hangupAttempts,
            deadlineMs: config.hangupDeadlineMs,
            callTimeoutMs: config.hangupCallTimeoutMs,
        };
    }

    private publishHangupStep(step: HangupStep): void {
        const message = `${step.method}: ${step.outcome}${step.detail ? ` (${step.detail})` : ''}`;
        this.console.info(`Hang-up ${message}`);
        this.publishSipEvent('hangup_attempt', message, {
            hangupMethod: step.method,
            outcome: step.outcome,
            verified: step.outcome === 'verified' ? true : step.outcome === 'unverified' ? false : undefined,
        });
    }

    private async robustHangup(): Promise<HangupResult> {
        this.endSipCall();
        const indoor = this.indoor;
        const result = await runHangup(
            {
                callState: () => indoor?.callState ?? (this.ring.isRinging ? 'ring' : 'idle'),
                sipAvailable: () => indoor?.sipAvailable() === true,
                sipTerminate: (ms) =>
                    indoor?.sipTerminate(ms) ??
                    Promise.resolve({ sent: 'none', response: false, detail: 'indoor SIP is off' }),
                sipRetransmit: (ms) =>
                    indoor?.sipRetransmit(ms) ?? Promise.resolve({ response: false, detail: 'indoor SIP is off' }),
                isapiAvailable: () =>
                    isIsapiTransportAvailable(this.config.isapiTransport, {
                        http: Boolean(this.config.ip),
                        sdk: Boolean(this.session),
                    }),
                isapiHangup: async (cmd) => {
                    const sent = await this.tunnel.callSignal(cmd, this.config.hangupCallTimeoutMs);
                    return sent.ok ? { ok: true } : { ok: false, detail: describeError(sent.error) };
                },
                sdkAvailable: () => Boolean(this.session),
                sdkHangup: async (cmd) => {
                    const sent = await this.calls.signal(cmd);
                    return sent.ok ? { ok: true } : { ok: false, detail: describeError(sent.error) };
                },
                getCallStatus: () => this.tunnel.callStatus(),
                rtpQuiet: () => indoor?.rtpQuiet !== false,
                incomingTerminated: () => indoor?.remoteTerminated === true,
                resetIncomingTerminated: () => indoor?.resetRemoteTerminated(),
                clearLocal: async () => {
                    await indoor?.clearLocal();
                    this.ring.set(false);
                    this.sipRinging = false;
                },
                now: () => new Date().toISOString(),
                sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                onStep: (step) => this.publishHangupStep(step),
            },
            this.hangupOptions(),
        );
        this.publishSipEvent('hangup', `method=${result.method} verified=${result.verified}`, {
            hangupMethod: result.method,
            verified: result.verified,
        });
        return result;
    }

    private async apiUnlock(id: string, actor?: ApiActor): Promise<void> {
        const doorNo = parseLockId(id);
        if (!doorNo) throw apiError(404, 'not_found', 'Unknown lock', { id });
        if (actor) {
            this.console.info(`Local API unlock door ${doorNo} by token "${actor.tokenName}" from ${actor.ip}`);
        }
        await this.door.control(doorNo, 'open');
        this.children.lock(doorNo)?.noteCommand('open');
        this.children.lock(doorNo)?.onUnlocked();
    }

    private apiStreamInfo(): StreamInfo {
        const channel = this.config.channel;
        return {
            rtsp: {
                main: rtspUrlWithoutCredentials(this.config, `${channel}01`),
                sub: rtspUrlWithoutCredentials(this.config, `${channel}02`),
            },
            webrtc: '/api/v1/webrtc/sessions',
        };
    }

    private async resolveMediaHubUrl(
        stream: WebRtcVideoStream,
    ): Promise<{ url: string; source: 'rebroadcast' | 'rtsp' } | undefined> {
        const channel = this.config.channel;
        const streamId = stream === 'main' ? `${channel}01` : `${channel}02`;
        try {
            const dev = sdk.systemManager?.getDeviceById<Settings>(this.id);
            if (dev && typeof dev.getSettings === 'function') {
                const settings = await dev.getSettings();
                const streamLabel = stream === 'main' ? 'main' : 'sub';
                const match = settings.find(
                    (s) =>
                        s.key === 'rtspRebroadcastUrl' &&
                        typeof s.value === 'string' &&
                        s.value.startsWith('rtsp://') &&
                        (String(s.subgroup ?? '')
                            .toLowerCase()
                            .includes(streamLabel) ||
                            String(s.subgroup ?? '').includes(streamId)),
                );
                if (match && typeof match.value === 'string') {
                    return { url: match.value, source: 'rebroadcast' };
                }
            }
        } catch {
            // Fall back to single shared direct RTSP pull
        }
        if (!this.config.ip) return undefined;
        return { url: rtspUrl(this.config, streamId), source: 'rtsp' };
    }

    private async beginApiTalk(sessionId: string, actor: ApiActor): Promise<TalkStatus> {
        const callState = this.indoor?.callState ?? (this.ring.isRinging ? 'ring' : 'idle');
        const sdkAudio = this.config.callAudioPath === CALL_AUDIO_PATH_SDK;
        const route: 'sdk' | 'sip' = callState === 'idle' || sdkAudio ? 'sdk' : 'sip';
        const owner = apiTalkOwner(sessionId);
        const lease = this.talkArbiter.acquire(owner, route);
        if (!lease.ok) {
            throw apiError(409, 'talk_busy', `Two-way audio is currently in use by ${lease.currentOwner}`, {
                owner: lease.currentOwner,
            });
        }
        try {
            if (callState === 'ring') {
                if (this.indoor && this.indoor.callState === 'ring') {
                    this.indoor.setMediaInput(undefined);
                    await this.indoor.answer({ media: sdkAudio ? 'signaling' : 'rtp' });
                    this.ring.set(false);
                    this.sipRinging = false;
                    this.beginSipCall();
                    this.refreshVideoStream();
                } else if (this.config.answerMode === ANSWER_MODE_SDK) {
                    const result = await this.calls.signal('answer');
                    if (result.ok) this.ring.set(false);
                }
            }
            if (route === 'sdk') {
                const source = createPushAudioSource();
                this.apiPushSource = { sessionId, source };
                await this.talk.start(async () => source);
            } else {
                this.sipCall.unmute();
                if (this.indoor) this.indoor.lastAnswerAudio = 'talk';
            }
            this.console.info(
                `Local API talk started (${owner}, route=${route}, actor="${actor.tokenName}" from ${actor.ip})`,
            );
            return this.talkArbiter.status();
        } catch (err) {
            if (this.apiPushSource?.sessionId === sessionId) {
                this.apiPushSource.source.stop();
                this.apiPushSource = undefined;
            }
            this.talkArbiter.release(owner, 'failed to start talk');
            throw err;
        }
    }

    private handleApiUplinkPcmu(sessionId: string, chunk: Uint8Array): void {
        const owner = apiTalkOwner(sessionId);
        const status = this.talkArbiter.status();
        if (status.owner !== owner) return;
        this.talkArbiter.touch(owner);
        if (status.route === 'sip') {
            this.indoor?.pushTalkAudio(chunk);
        } else if (status.route === 'sdk' && this.apiPushSource?.sessionId === sessionId) {
            this.apiPushSource.source.push(chunk);
        }
    }

    private async endApiTalk(sessionId: string, reason: string): Promise<void> {
        const owner = apiTalkOwner(sessionId);
        const wasOwner = this.talkArbiter.release(owner, reason);
        if (this.apiPushSource?.sessionId === sessionId) {
            const prev = this.apiPushSource;
            this.apiPushSource = undefined;
            prev.source.stop();
            await this.talk.stop(reason);
        }
        if (wasOwner && this.indoor?.callState === 'onCall' && this.config.callAudioPath !== CALL_AUDIO_PATH_SDK) {
            this.sipCall.mute();
        }
    }

    // --- Camera and video -------------------------------------------------------------

    async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
        // Always the camera streams only. Do not advertise a second sip-call
        // id; a new stream identity can desync HomeKit from Talk (Press #4).
        return streamOptions(this.config.channel);
    }

    async getVideoStream(options?: RequestMediaStreamOptions): Promise<MediaObject> {
        const streams = streamOptions(this.config.channel);
        const stream = streams.find((s) => s.id === options?.id) ?? streams[0];
        await this.maybeAnswerSipOnView();
        const callState = this.indoor?.callState ?? 'off';
        this.console.info(`getVideoStream: using RTSP (SIP call ${callState}) id=${options?.id ?? stream.id}`);
        const media: MediaStreamUrl = {
            container: 'rtsp',
            url: rtspUrl(this.config, stream.id!),
            mediaStreamOptions: stream,
        };
        return this.createMediaObject(media, ScryptedMimeTypes.MediaStreamUrl);
    }

    /**
     * When the answer trigger is "Open view" and a call is ringing, opening
     * the view sends 200 OK (silence until talk starts). The camera view
     * itself always stays on doorbell RTSP.
     */
    private async maybeAnswerSipOnView(): Promise<void> {
        if (!this.indoor) return;
        const action = sipViewAction({
            answerMode: this.config.answerMode,
            trigger: this.config.sipAnswerTrigger,
            callState: this.indoor.callState,
            callAudioPath: this.config.callAudioPath,
        });
        if (action !== 'answer-rtp' && action !== 'answer-only') return;
        try {
            await this.indoor.answer({
                media: action === 'answer-only' ? 'signaling' : 'rtp',
            });
            this.ring.set(false);
            this.sipRinging = false;
            this.beginSipCall();
            this.refreshVideoStream();
        } catch (e) {
            this.console.warn(`SIP answer from the camera view failed, continuing with RTSP: ${String(e)}`);
        }
    }

    async takePicture(): Promise<MediaObject> {
        const jpeg = unwrap(await this.withSdk((host, userId) => host.captureJpeg(userId, this.config.channel)));
        return mediaManager.createMediaObject(Buffer.from(jpeg), 'image/jpeg');
    }

    async getPictureOptions(): Promise<ResponsePictureOptions[]> {
        return [];
    }

    // --- Intercom ----------------------------------------------------------------------

    async startIntercom(media: MediaObject): Promise<void> {
        this.console.info(`startIntercom: entered (SIP call ${this.indoor?.callState ?? 'off'})`);
        const input = await mediaManager.convertMediaObjectToJSON<FFmpegInput>(media, ScryptedMimeTypes.FFmpegInput);
        const ffmpegPath = await mediaManager.getFFmpegPath();
        const talk = this.indoor
            ? sipTalkAction({
                  answerMode: this.config.answerMode,
                  trigger: this.config.sipAnswerTrigger,
                  callState: this.indoor.callState,
              })
            : 'none';
        this.console.info(`startIntercom: SIP action ${talk} (${input.inputArguments?.length ?? 0} ffmpeg input args)`);
        const sdkAudio = this.config.callAudioPath === CALL_AUDIO_PATH_SDK;
        const hkRoute: 'sdk' | 'sip' = (talk === 'answer' || talk === 'attach') && !sdkAudio ? 'sip' : 'sdk';
        this.talkArbiter.acquire('homekit', hkRoute);
        this.intercomHangup.onStartIntercom();
        if (talk === 'answer' && this.indoor) {
            this.indoor.setMediaInput(sdkAudio ? undefined : input);
            await this.indoor.answer({ media: sdkAudio ? 'signaling' : 'rtp' });
            this.ring.set(false);
            this.sipRinging = false;
            this.beginSipCall();
            this.noteCallViewOpen();
            this.sipCall.unmute();
            this.refreshVideoStream();
            if (sdkAudio) await this.startSdkTalk(input, ffmpegPath);
            return;
        }
        if (talk === 'attach' && this.indoor) {
            this.noteCallViewOpen();
            this.sipCall.unmute();
            this.ring.set(false);
            this.sipRinging = false;
            if (sdkAudio) {
                await this.startSdkTalk(input, ffmpegPath);
                return;
            }
            this.indoor.setMediaInput(input);
            await this.indoor.replaceTalkInput(input);
            return;
        }
        if (this.config.answerMode === ANSWER_MODE_SDK && this.ring.isRinging) {
            this.answeredForTalk = (await this.calls.signal('answer')).ok;
            this.ring.set(false);
        }
        await this.startSdkTalk(input, ffmpegPath);
    }

    private async startSdkTalk(input: FFmpegInput, ffmpegPath: string): Promise<void> {
        await this.talk.start(async (codec) =>
            spawnFfmpegAudio(ffmpegPath, ffmpegTalkArguments(input.inputArguments ?? [], codec), this.console),
        );
    }

    async stopIntercom(): Promise<void> {
        this.talkArbiter.release('homekit');
        await this.talk.stop();
        if (this.indoor?.callState === 'onCall') {
            const sdkAudio = this.config.callAudioPath === CALL_AUDIO_PATH_SDK;
            this.console.info(sdkAudio ? 'stopIntercom: stopped SDK talk' : 'stopIntercom: muting SIP talk (silence)');
            this.sipCall.mute();
            if (!sdkAudio) {
                await this.indoor
                    .replaceTalkInput({ inputArguments: [] })
                    .catch((e) => this.console.warn(`Failed to mute SIP talk: ${String(e)}`));
            }
            if (this.intercomHangup.onStopIntercom() === 'close-view') {
                this.noteCallViewClosed();
            }
            return;
        }
        if (this.answeredForTalk) {
            this.answeredForTalk = false;
            await this.robustHangup().catch((e) =>
                this.console.warn(`Hang-up after intercom stop failed: ${String(e)}`),
            );
        }
    }

    private beginSipCall(): void {
        this.sipCall.start({
            hangupAfterViewClosedSec: this.config.hangupAfterViewClosedSec,
            maxCallLengthSec: this.config.maxCallLengthSec,
        });
        this.noteCallViewOpen();
        for (const sessionId of this.webrtc?.listSessionIds() ?? []) {
            if (!this.webrtcCallViews.has(sessionId)) {
                this.webrtcCallViews.set(sessionId, this.sipCall.streamOpened());
            }
        }
        // If an API WebRTC session held idle SDK talk when the call was answered,
        // release the doorbell's SDK voice channel and route uplink to the SIP bridge.
        const current = this.talkArbiter.status();
        const apiId = sessionIdFromTalkOwner(current.owner);
        if (apiId && current.route === 'sdk' && this.config.callAudioPath !== CALL_AUDIO_PATH_SDK) {
            if (this.apiPushSource?.sessionId === apiId) {
                const prev = this.apiPushSource;
                this.apiPushSource = undefined;
                prev.source.stop();
                void this.talk.stop('switched to SIP call');
            }
            this.talkArbiter.setRoute(current.owner, 'sip', 'switched to SIP call');
            this.sipCall.unmute();
        }
    }

    private endSipCall(): void {
        this.callView = undefined;
        this.webrtcCallViews.clear();
        this.intercomHangup.reset();
        this.sipCall.end();
        // Keep WebRTC video sessions open, but mute & release any API SIP talk lease
        // so the microphone never silently reopens on idle SDK talk.
        const current = this.talkArbiter.status();
        const apiId = sessionIdFromTalkOwner(current.owner);
        if (apiId && current.route === 'sip') {
            this.webrtc?.muteSession(apiId);
            this.talkArbiter.release(current.owner, 'call ended');
        }
        void Promise.resolve(this.indoor?.stopBridge()).finally(() => this.refreshVideoStream());
    }

    private noteCallViewOpen(): void {
        if (!this.sipCall.isActive) return;
        if (!this.callView) this.callView = this.sipCall.streamOpened();
    }

    private noteCallViewClosed(): void {
        this.callView?.close();
        this.callView = undefined;
    }

    /**
     * Ask HomeKit / the prebuffer mixin to call getVideoStream again only when
     * the advertised stream options actually changed. A no-op emit restarts
     * the prebuffer and can stall HomeKit Talk (Press #3/#4).
     */
    private refreshVideoStream(): void {
        void this.getVideoStreamOptions()
            .then((opts) => {
                if (!videoStreamOptionsChanged(this.lastVideoStreamOptions, opts)) {
                    this.lastVideoStreamOptions = opts;
                    return;
                }
                this.lastVideoStreamOptions = opts;
                return this.onDeviceEvent(ScryptedInterface.VideoCamera, opts);
            })
            .catch((e) => this.console.warn(`Failed to refresh the camera stream: ${String(e)}`));
    }

    private hangupSipCall(reason: SipCallHangupReason): void {
        this.console.info(`Hanging up SIP call (${reason === 'view-closed' ? 'view closed' : 'max call length'})`);
        void this.robustHangup().catch((e) => this.console.warn(`SIP call hang-up failed: ${String(e)}`));
    }

    // --- Reboot, Readme, Settings ---------------------------------------------------------

    async reboot(): Promise<void> {
        unwrap(await this.withSdk((host, userId) => host.reboot(userId)));
    }

    async getReadmeMarkdown(): Promise<string> {
        return readReadme('DOORBELL_README.md');
    }

    async getSettings(): Promise<Setting[]> {
        const status = this.session?.status;
        let connection = 'Not configured';
        if (!this.env.host) connection = 'SDK not available';
        else if (status) connection = status.lastError ? `${status.state}: ${status.lastError}` : status.state;
        const config = this.config;
        const indoor = config.indoor.enabled
            ? `${this.indoor?.registerState ?? 'idle'} as ${config.indoor.number}`
            : 'Off';
        const scheme = this.api?.tlsEnabled ? 'https' : 'http';
        const localApi = !config.localApiEnabled
            ? 'Off'
            : this.api
              ? `Listening on ${scheme}://${this.api.bindAddress}:${this.api.port}`
              : `Not listening (${this.resolveLocalApiBind(config)}:${config.localApiPort})`;
        return [
            ...doorbellSettings(config, {
                sdk: this.env.sdkStatus(),
                connection,
                indoor,
                localApi,
                localApiTlsFingerprint: this.api?.certFingerprint,
            }),
            ...tokenSettings(this.tokens),
        ];
    }

    async putSetting(key: string, value: SettingValue): Promise<void> {
        if (isTokenSettingKey(key)) {
            putTokenSetting(this.tokens, key, value);
            void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
            return;
        }
        if (PASSWORD_KEYS.includes(key) && isPasswordPlaceholder(value)) return;
        this.storage.setItem(key, serializeSetting(key, value));

        if (LOGIN_KEYS.includes(key)) {
            const config = this.config;
            if (this.session) {
                await this.session.updateConfig({
                    address: config.ip,
                    port: config.sdkPort,
                    username: config.username,
                    password: config.password,
                });
            } else {
                this.startSession();
            }
        }
        if (
            (key === SettingKey.ProvidedDevices || key === SettingKey.LockCount) &&
            this.session?.status.state === 'connected'
        )
            await this.onConnected();
        if (key === SettingKey.RingSource) this.updateCallStatusPolling();
        if (ISAPI_TRANSPORT_KEYS.includes(key)) this.tunnel = new IsapiTunnel(this.createIsapiTransport());
        if (INDOOR_KEYS.includes(key)) void this.startIndoor();
        if (LOCAL_API_KEYS.includes(key)) void this.startLocalApi();
        if (key === SettingKey.EventLogSize || key === SettingKey.EventLogPersist) {
            this.eventLog.configure({ size: this.config.eventLogSize, persist: this.config.eventLogPersist });
        }
        void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
    }

    // --- Child devices --------------------------------------------------------------------

    async getDevice(nativeId: string): Promise<unknown> {
        return this.children.get(nativeId);
    }

    async releaseDevice(_id: string, nativeId: string): Promise<void> {
        this.children.release(nativeId);
    }

    /** Stops polling, talk, the indoor UA, the local API and the SDK session. */
    async release(): Promise<void> {
        clearInterval(this.pollTimer);
        for (const off of this.unsubscribe.splice(0)) off();
        this.motion.reset();
        await this.api?.stop().catch((e) => this.console.warn(`Local API stop failed: ${String(e)}`));
        this.api = undefined;
        this.tokens.flush();
        this.eventLog.flush();
        await this.indoor?.stop().catch((e) => this.console.warn(`Indoor SIP stop failed: ${String(e)}`));
        this.indoor = undefined;
        await this.talk.stop('device released').catch((e) => this.console.warn(`Talk stop failed: ${String(e)}`));
        this.children.releaseAll();
        await this.session?.stop();
    }
}

function toLocalEvent(
    event: DoorbellEvent,
    time?: { year: number; month: number; day: number; hour: number; minute: number; second: number },
): (Omit<LocalEvent, 'id' | 'at'> & { at?: string }) | undefined {
    const at = time ? formatDeviceTime(time) : undefined;
    switch (event.kind) {
        case 'motion':
            return { type: 'motion', at };
        case 'ring':
            return { type: 'ring', at };
        case 'ring-ended':
            return { type: 'cancel', at };
        case 'unlocked':
            return {
                type: 'unlock',
                at,
                lockId: String(event.doorNo),
                lockName: event.lockName ?? `Door ${event.doorNo}`,
                source: event.source,
                person: event.person,
                card: event.card,
            };
        case 'locked':
            return { type: 'locked', at, lockId: String(event.doorNo) };
        case 'door-opened':
        case 'door-closed':
        case 'door-not-closed':
        case 'door-forced':
            return { type: event.kind, at, lockId: String(event.doorNo) };
        default:
            return undefined;
    }
}

function formatDeviceTime(time: {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
}): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${time.year}-${pad(time.month)}-${pad(time.day)}T${pad(time.hour)}:${pad(time.minute)}:${pad(time.second)}`;
}

/** Accepts "1", "Door 1", "Door1", or a nativeId ending in -lock-N. */
export function parseLockId(id: string): number | undefined {
    const trimmed = id.trim();
    const native = trimmed.match(/-lock-(\d+)$/);
    if (native) return parseInt(native[1], 10);
    const named = trimmed.match(/^(?:door\s*)?(\d+)$/i);
    if (named) return parseInt(named[1], 10);
    return undefined;
}
