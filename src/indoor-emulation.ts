/**
 * Indoor-station SIP emulation: registers as the configured indoor number,
 * raises the Scrypted ring on INVITE, and can answer with SDP + an RTP bridge.
 */

import type { FFmpegInput } from '@scrypted/sdk';
import type { IndoorCallSurface } from './virtual-isapi';
import { startRtpBridge, type StartedBridge } from './sip/rtp-bridge';
import { pidIsAlive, reapPids } from './sip/ffmpeg-process';
import { startIdleFfmpegWatchdog, type IdleFfmpegWatchdog } from './sip/idle-watchdog';
import type { UaEvent } from './sip/ua';
import { IndoorSipUa, pickContactAddress } from './sip/ua';
import type { IndoorCallState, IndoorSipConfig, RegisterState, SipLogger } from './sip/types';
import { formatLog } from './log';
import { DEFAULT_SIP_MEDIA, type SipMediaOptions } from './sip/media-options';

export type IndoorEmulationEvent = UaEvent | 'registered' | 'registration-failed' | 'unregistered';

export interface IndoorEmulationHooks {
    ffmpegPath(): Promise<string>;
    logger: SipLogger;
    /** Live SIP media settings; read at answer so a settings change applies mid-session. */
    sipMedia?(): SipMediaOptions;
}

export class IndoorEmulation implements IndoorCallSurface {
    private ua: IndoorSipUa | undefined;
    private bridge: StartedBridge | undefined;
    private media: FFmpegInput | undefined;
    private readonly callListeners = new Set<(state: IndoorCallState) => void>();
    private readonly eventListeners = new Set<(event: IndoorEmulationEvent) => void>();
    private lastRegister: RegisterState = 'idle';
    private registerTimer: NodeJS.Timeout | undefined;
    private offUa: (() => void) | undefined;
    private watchdog: IdleFfmpegWatchdog | undefined;
    private orphanPids: number[] = [];

    constructor(
        private config: IndoorSipConfig,
        private readonly hooks: IndoorEmulationHooks,
    ) {}

    get callState(): IndoorCallState {
        return this.ua?.callState ?? 'idle';
    }

    get registerState(): RegisterState {
        return this.ua?.registerState ?? this.lastRegister;
    }

    get enabled(): boolean {
        return this.config.enabled;
    }

    onCallStateChange(listener: (state: IndoorCallState) => void): () => void {
        this.callListeners.add(listener);
        return () => this.callListeners.delete(listener);
    }

    onEvent(listener: (event: IndoorEmulationEvent) => void): () => void {
        this.eventListeners.add(listener);
        return () => this.eventListeners.delete(listener);
    }

    async start(config?: IndoorSipConfig): Promise<void> {
        if (config) this.config = config;
        await this.stop();
        if (!this.config.enabled) return;
        const ua = new IndoorSipUa(this.config, this.hooks.logger);
        this.ua = ua;
        this.offUa = ua.onEvent((event) => {
            if (event === 'hangup' || event === 'cleared') {
                void this.stopBridge();
            }
            this.emit(event);
            this.emitCallState();
        });
        await ua.start();
        this.lastRegister = ua.registerState;
        this.registerTimer = setInterval(() => this.pollRegistration(), 1000);
        this.watchdog?.stop();
        this.watchdog = startIdleFfmpegWatchdog({
            isIdle: () => this.callState === 'idle',
            pids: () => this.liveFfmpegPids(),
            logger: this.hooks.logger,
        });
    }

    async stop(): Promise<void> {
        this.watchdog?.stop();
        this.watchdog = undefined;
        if (this.registerTimer) {
            clearInterval(this.registerTimer);
            this.registerTimer = undefined;
        }
        await this.stopBridge();
        this.offUa?.();
        this.offUa = undefined;
        const ua = this.ua;
        this.ua = undefined;
        this.media = undefined;
        await ua?.stop();
        this.emitCallState();
    }

    /** Whether the last SIP answer sent silence or talk audio. */
    lastAnswerAudio: 'silence' | 'talk' | undefined;

    /** Holds the FFmpeg input from Scrypted intercom, used when answering. */
    setMediaInput(input: FFmpegInput | undefined): void {
        this.media = input;
    }

    /** Inbound SIP audio/video as an FFmpeg input, or undefined if no call is bridged. */
    async createPlaybackInput(): Promise<FFmpegInput | undefined> {
        const input = await this.bridge?.createPlaybackInput();
        return input as FFmpegInput | undefined;
    }

    /** Attach or replace the talk send path on an already-answered call. */
    async replaceTalkInput(input: FFmpegInput): Promise<void> {
        this.media = input;
        if (!this.bridge) throw new Error('No call is in progress');
        await this.bridge.replaceSendInput(input);
        this.lastAnswerAudio = input.inputArguments?.length ? 'talk' : 'silence';
    }

    /** Push raw G.711 bytes directly into the active SIP RTP bridge pacer. */
    pushTalkAudio(chunk: Uint8Array): boolean {
        if (!this.bridge) return false;
        this.bridge.pushAudio(chunk);
        return true;
    }

    async answer(opts?: { media?: 'rtp' | 'signaling' }): Promise<void> {
        const ua = this.ua;
        if (!ua || ua.callState !== 'ring') {
            if (ua?.callState === 'onCall') return;
            throw new Error('No call is in progress');
        }
        const offer = ua.offerSdp;
        if (!offer) throw new Error('No call is in progress');
        const localIp = pickContactAddress(this.config.contactAddress || this.config.bindAddress) ?? '0.0.0.0';
        const ffmpegPath = await this.hooks.ffmpegPath();
        const signaling = opts?.media === 'signaling';
        const media = this.hooks.sipMedia?.() ?? DEFAULT_SIP_MEDIA;
        const started = await startRtpBridge(offer, {
            localIp,
            ffmpegPath,
            input: this.media ?? { inputArguments: [] },
            allowedDestIp: this.config.registrarHost,
            logger: this.hooks.logger,
            sendAudio: !signaling,
            audioDirection: signaling ? 'inactive' : 'sendrecv',
            preferredCodec: media.codec,
            ptimeMs: media.ptimeMs,
            rtcpEnabled: media.rtcpEnabled,
            learnSource: media.learnSource,
        });
        this.bridge = started;
        this.lastAnswerAudio = signaling ? 'silence' : this.media?.inputArguments?.length ? 'talk' : 'silence';
        this.hooks.logger.info(
            formatLog('sip', 'answer', {
                encoding: started.audio.encoding,
                port: started.audio.localPort,
                videoPort: started.video?.localPort,
                ssrc: started.audio.ssrc,
                audio: signaling ? 'signaling' : (this.lastAnswerAudio ?? 'unknown'),
            }),
        );
        if (!ua.answer(started.answerSdp)) {
            await started.stop();
            this.bridge = undefined;
            throw new Error('No call is in progress');
        }
        this.emitCallState();
    }

    async hangup(): Promise<void> {
        const result = await this.sipTerminate(2000);
        await this.clearLocal();
        if (result.sent === 'none' && !result.response) throw new Error('No call is in progress');
    }

    get rtpQuiet(): boolean {
        return this.bridge === undefined;
    }

    get remoteTerminated(): boolean {
        return this.ua?.remoteTerminated === true;
    }

    resetRemoteTerminated(): void {
        this.ua?.resetRemoteTerminated();
    }

    sipAvailable(): boolean {
        const ua = this.ua;
        return Boolean(ua && (ua.callState !== 'idle' || ua.hasPendingTerminate));
    }

    async sipTerminate(
        timeoutMs: number,
    ): Promise<{ sent: 'bye' | 'reject' | 'none'; response: boolean; detail?: string }> {
        const ua = this.ua;
        if (!ua) return { sent: 'none', response: false, detail: 'indoor SIP is not running' };
        // Stop sending RTP immediately so verification can see a quiet send path.
        await this.stopBridge();
        return ua.terminateWait(timeoutMs);
    }

    async sipRetransmit(timeoutMs: number): Promise<{ response: boolean; detail?: string }> {
        const ua = this.ua;
        if (!ua) return { response: false, detail: 'indoor SIP is not running' };
        return ua.retransmitWait(timeoutMs);
    }

    async clearLocal(): Promise<void> {
        await this.stopBridge();
        this.ua?.forceClear();
        this.emitCallState();
    }

    /** Pids of talkback FFmpeg processes still associated with this call. */
    liveFfmpegPids(): number[] {
        const fromBridge = this.bridge?.pids() ?? [];
        return [...new Set([...fromBridge, ...this.orphanPids])].filter((pid) => pidIsAlive(pid));
    }

    /**
     * Stop the RTP bridge, wait for FFmpeg to exit, and SIGKILL any leftover
     * talkback pids. Safe to call when idle or when no bridge is running.
     */
    async stopBridge(): Promise<boolean> {
        const running = this.bridge;
        this.bridge = undefined;
        const pids = running ? running.pids() : [...this.orphanPids];
        if (running) {
            this.orphanPids = running.pids();
            await running.stop().catch(() => undefined);
        }
        const reaped = reapPids(pids);
        this.orphanPids = pids.filter((pid) => pidIsAlive(pid));
        return pids.length > 0 || reaped > 0;
    }

    async reject(): Promise<void> {
        const ua = this.ua;
        if (!ua || ua.callState !== 'ring') throw new Error('No call is in progress');
        if (!ua.reject()) throw new Error('No call is in progress');
        this.emitCallState();
    }

    private pollRegistration(): void {
        const state = this.ua?.registerState ?? 'idle';
        if (state === this.lastRegister) return;
        const previous = this.lastRegister;
        this.lastRegister = state;
        if (state === 'registered') this.emit('registered');
        else if (state === 'failed') this.emit('registration-failed');
        else if (state === 'unregistered' && previous === 'registered') this.emit('unregistered');
    }

    private emit(event: IndoorEmulationEvent): void {
        for (const listener of this.eventListeners) {
            try {
                listener(event);
            } catch (e) {
                this.hooks.logger.warn(`Indoor emulation listener failed: ${String(e)}`);
            }
        }
    }

    private emitCallState(): void {
        const state = this.callState;
        for (const listener of this.callListeners) {
            try {
                listener(state);
            } catch (e) {
                this.hooks.logger.warn(`Indoor emulation listener failed: ${String(e)}`);
            }
        }
    }
}
