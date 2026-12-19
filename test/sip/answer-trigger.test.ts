import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sipTalkAction, sipViewAction } from '../../src/sip/answer-trigger';
import {
    ANSWER_MODE_OFF,
    ANSWER_MODE_SDK,
    ANSWER_MODE_SIP,
    parseSipAnswerTrigger,
    CALL_AUDIO_PATH_SDK,
    CALL_AUDIO_PATH_SIP,
    SIP_ANSWER_TRIGGER_NEVER,
    SIP_ANSWER_TRIGGER_TALK,
    SIP_ANSWER_TRIGGER_VIEW,
} from '../../src/settings';

test('parseSipAnswerTrigger defaults to Talk button and rejects unknown values', () => {
    assert.equal(parseSipAnswerTrigger(null), SIP_ANSWER_TRIGGER_TALK);
    assert.equal(parseSipAnswerTrigger(''), SIP_ANSWER_TRIGGER_TALK);
    assert.equal(parseSipAnswerTrigger('nope'), SIP_ANSWER_TRIGGER_TALK);
    assert.equal(parseSipAnswerTrigger(SIP_ANSWER_TRIGGER_TALK), SIP_ANSWER_TRIGGER_TALK);
    assert.equal(parseSipAnswerTrigger(SIP_ANSWER_TRIGGER_VIEW), SIP_ANSWER_TRIGGER_VIEW);
    assert.equal(parseSipAnswerTrigger(SIP_ANSWER_TRIGGER_NEVER), SIP_ANSWER_TRIGGER_NEVER);
});

test('startIntercom answers a ringing INVITE on Talk button or Open view, not Never', () => {
    const sip = { answerMode: ANSWER_MODE_SIP } as const;
    assert.equal(sipTalkAction({ ...sip, trigger: SIP_ANSWER_TRIGGER_TALK, callState: 'ring' }), 'answer');
    assert.equal(sipTalkAction({ ...sip, trigger: SIP_ANSWER_TRIGGER_VIEW, callState: 'ring' }), 'answer');
    assert.equal(sipTalkAction({ ...sip, trigger: SIP_ANSWER_TRIGGER_NEVER, callState: 'ring' }), 'none');
    assert.equal(
        sipTalkAction({ answerMode: ANSWER_MODE_SDK, trigger: SIP_ANSWER_TRIGGER_TALK, callState: 'ring' }),
        'none',
    );
    assert.equal(
        sipTalkAction({ answerMode: ANSWER_MODE_OFF, trigger: SIP_ANSWER_TRIGGER_VIEW, callState: 'ring' }),
        'none',
    );
});

test('startIntercom attaches the mic to an already-answered SIP call', () => {
    assert.equal(
        sipTalkAction({
            answerMode: ANSWER_MODE_SIP,
            trigger: SIP_ANSWER_TRIGGER_TALK,
            callState: 'onCall',
        }),
        'attach',
    );
    assert.equal(
        sipTalkAction({
            answerMode: ANSWER_MODE_SIP,
            trigger: SIP_ANSWER_TRIGGER_NEVER,
            callState: 'onCall',
        }),
        'attach',
    );
    assert.equal(
        sipTalkAction({
            answerMode: ANSWER_MODE_SIP,
            trigger: SIP_ANSWER_TRIGGER_TALK,
            callState: 'idle',
        }),
        'none',
    );
});

test('opening the view answers only when the trigger is Open view; the view stays on RTSP', () => {
    const sip = { answerMode: ANSWER_MODE_SIP } as const;
    assert.equal(sipViewAction({ ...sip, trigger: SIP_ANSWER_TRIGGER_TALK, callState: 'ring' }), 'none');
    assert.equal(sipViewAction({ ...sip, trigger: SIP_ANSWER_TRIGGER_NEVER, callState: 'ring' }), 'none');
    assert.equal(
        sipViewAction({
            ...sip,
            trigger: SIP_ANSWER_TRIGGER_VIEW,
            callState: 'ring',
            callAudioPath: CALL_AUDIO_PATH_SIP,
        }),
        'answer-rtp',
    );
    assert.equal(
        sipViewAction({
            ...sip,
            trigger: SIP_ANSWER_TRIGGER_VIEW,
            callState: 'ring',
            callAudioPath: CALL_AUDIO_PATH_SDK,
        }),
        'answer-only',
    );
    assert.equal(
        sipViewAction({
            ...sip,
            trigger: SIP_ANSWER_TRIGGER_TALK,
            callState: 'onCall',
            callAudioPath: CALL_AUDIO_PATH_SIP,
        }),
        'none',
    );
    assert.equal(
        sipViewAction({
            ...sip,
            trigger: SIP_ANSWER_TRIGGER_TALK,
            callState: 'onCall',
            callAudioPath: CALL_AUDIO_PATH_SDK,
        }),
        'none',
    );
    assert.equal(sipViewAction({ ...sip, trigger: SIP_ANSWER_TRIGGER_TALK, callState: 'idle' }), 'none');
});
