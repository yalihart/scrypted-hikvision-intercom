import type { HangupMethodUsed, HangupStep } from '../call-hangup';
import type { IndoorCallState, RegisterState } from '../sip/types';
import type { UnlockSource } from '../unlock-source';

export interface LockStatus {
    id: string;
    name: string;
    state?: string;
}

export type TalkOwner = 'none' | 'homekit' | `api:${string}`;
export type TalkRoute = 'none' | 'sdk' | 'sip';

export interface TalkStatus {
    owner: TalkOwner;
    route: TalkRoute;
}

export type WebRtcVideoStream = 'sub' | 'main';
export type WebRtcAudioMode = 'recvonly' | 'sendrecv';

export interface WebRtcSessionRequest {
    sdp: string;
    video?: WebRtcVideoStream;
    audio?: WebRtcAudioMode;
}

export interface WebRtcSessionResponse {
    id: string;
    sdp: string;
    talk: TalkStatus;
}

export interface StatusResponse {
    ok: true;
    registration: { state: RegisterState; number?: string };
    call: { state: IndoorCallState };
    talk?: TalkStatus;
    locks: LockStatus[];
    api: { bindAddress: string; port: number; tls?: boolean; certFingerprint?: string };
}

export interface StreamInfo {
    rtsp: { main: string; sub: string };
    /** WebRTC signaling endpoint when available. */
    webrtc?: string;
    /** Reserved for a later in-plugin proxy; omitted until that path exists. */
    proxy?: string;
}

export interface CallActionResult {
    ok: true;
    state: IndoorCallState;
    idempotent?: boolean;
    /** Present after a SIP answer: silence when no talk session is providing a mic. */
    audio?: 'silence' | 'talk';
    /** Present after hangup: which method ended the call, and whether it was verified. */
    method?: HangupMethodUsed;
    verified?: boolean;
    steps?: HangupStep[];
}

/** Who triggered an API write (token name or "loopback", plus the client IP). */
export interface ApiActor {
    tokenName: string;
    ip: string;
}

export interface LocalApiBackend {
    status(): StatusResponse | Promise<StatusResponse>;
    answer(): Promise<CallActionResult>;
    reject(): Promise<CallActionResult>;
    hangup(): Promise<CallActionResult>;
    unlock(id: string, confirm: boolean, actor?: ApiActor): Promise<void>;
    snapshot(): Promise<Buffer>;
    streamInfo(): StreamInfo;
    createWebRtcSession?(
        request: WebRtcSessionRequest,
        context: { tokenId?: string; actor: ApiActor },
    ): Promise<WebRtcSessionResponse>;
    deleteWebRtcSession?(id: string, context: { tokenId?: string; isAdmin: boolean }): Promise<void>;
    closeWebRtcSessionsForToken?(tokenId: string): Promise<void> | void;
    closeAllWebRtcSessions?(): Promise<void> | void;
}

export interface UnlockEventFields {
    lockId: string;
    lockName?: string;
    source: UnlockSource;
    person?: string;
    card?: string;
    at: string;
    picture?: string;
}
