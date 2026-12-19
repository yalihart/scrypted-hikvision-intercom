/**
 * When a HomeKit (or other) client should answer a ringing SIP INVITE.
 *
 * HomeKit has no Answer action: the notification opens the camera view with a
 * talk button. `startIntercom` is that talk button. Opening the view is
 * `getVideoStream`. The SIP answer trigger setting chooses which of those
 * sends 200 OK.
 */

import {
    ANSWER_MODE_SIP,
    CALL_AUDIO_PATH_SIP,
    SIP_ANSWER_TRIGGER_NEVER,
    SIP_ANSWER_TRIGGER_VIEW,
    type AnswerMode,
    type CallAudioPath,
    type SipAnswerTrigger,
} from '../settings';
import type { IndoorCallState } from './types';

export type SipTalkAction = 'answer' | 'attach' | 'none';
export type SipViewAction = 'answer-rtp' | 'answer-only' | 'none';

/** What `startIntercom` should do when Indoor SIP is the answer mode. */
export function sipTalkAction(opts: {
    answerMode: AnswerMode;
    trigger: SipAnswerTrigger;
    callState: IndoorCallState;
}): SipTalkAction {
    if (opts.answerMode !== ANSWER_MODE_SIP) return 'none';
    if (opts.callState === 'onCall') return 'attach';
    if (opts.callState === 'ring' && opts.trigger !== SIP_ANSWER_TRIGGER_NEVER) return 'answer';
    return 'none';
}

/** What `getVideoStream` should do when Indoor SIP is the answer mode. */
export function sipViewAction(opts: {
    answerMode: AnswerMode;
    trigger: SipAnswerTrigger;
    callState: IndoorCallState;
    callAudioPath?: CallAudioPath;
}): SipViewAction {
    if (opts.answerMode !== ANSWER_MODE_SIP) return 'none';
    // The HomeKit view always stays on doorbell RTSP. Opening the view may
    // still send 200 OK; 'answer-rtp' uses SIP RTP for talk, 'answer-only'
    // is the signaling-only (SDK talk) path.
    if (opts.callState === 'onCall') return 'none';
    if (opts.callState === 'ring' && opts.trigger === SIP_ANSWER_TRIGGER_VIEW) {
        return opts.callAudioPath === CALL_AUDIO_PATH_SIP ? 'answer-rtp' : 'answer-only';
    }
    return 'none';
}
