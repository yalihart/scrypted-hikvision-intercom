import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RTCPeerConnection } from 'werift';
import { EventLog } from '../../src/event-log';
import { apiError } from '../../src/local-api/errors';
import type { MediaHub, MediaHubSubscriber, MediaHubSubscription } from '../../src/local-api/media-hub';
import { LocalApiServer } from '../../src/local-api/server';
import { apiTalkOwner, TalkArbiter } from '../../src/local-api/talk-arbiter';
import { TokenStore } from '../../src/local-api/tokens';
import type { LocalApiBackend, WebRtcVideoStream } from '../../src/local-api/types';
import { WebRtcSessionManager } from '../../src/local-api/webrtc';
import { MemoryStorage } from '../helpers/scrypted';

async function makeClientOffer(audio: 'recvonly' | 'sendrecv' = 'recvonly'): Promise<string> {
    const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false });
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: audio });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdp = offer.sdp;
    await pc.close();
    return sdp;
}

class FakeMediaHub implements MediaHub {
    readonly subscribers = new Map<WebRtcVideoStream, Set<MediaHubSubscriber>>();
    failWithUnavailable = false;
    stoppedAll = false;

    async subscribe(stream: WebRtcVideoStream, subscriber: MediaHubSubscriber): Promise<MediaHubSubscription> {
        if (this.failWithUnavailable) {
            throw apiError(503, 'media_unavailable', 'Video stream unavailable');
        }
        let set = this.subscribers.get(stream);
        if (!set) {
            set = new Set();
            this.subscribers.set(stream, set);
        }
        set.add(subscriber);
        return {
            unsubscribe: () => {
                set?.delete(subscriber);
            },
        };
    }

    count(stream?: WebRtcVideoStream): number {
        if (stream) return this.subscribers.get(stream)?.size ?? 0;
        let total = 0;
        for (const s of this.subscribers.values()) total += s.size;
        return total;
    }

    async stopAll(): Promise<void> {
        this.stoppedAll = true;
        this.subscribers.clear();
    }
}

async function setupHarness(options: { allowLoopback?: boolean; maxSessions?: number } = {}) {
    const storage = new MemoryStorage();
    const tokens = new TokenStore(storage);
    const events = new EventLog(storage);
    const hub = new FakeMediaHub();
    const talkEvents: Array<{ owner: string; route: string; reason?: string }> = [];
    const openedSessions: string[] = [];
    const closedSessions: string[] = [];
    let callState: 'idle' | 'ring' | 'onCall' = 'idle';
    let answerCount = 0;

    const managerRef: { current?: WebRtcSessionManager } = {};
    const arbiter = new TalkArbiter({
        idleMs: 0,
        onChange: (status, reason) => {
            talkEvents.push({ owner: status.owner, route: status.route, reason });
            server.publish(
                events.append({
                    type: 'talk',
                    talkOwner: status.owner,
                    talkRoute: status.route,
                    message: reason,
                }),
            );
        },
        onPreempted: (sessionId) => {
            managerRef.current?.muteSession(sessionId);
        },
    });

    const manager = new WebRtcSessionManager({
        hub,
        ffmpegPath: async () => '/usr/bin/ffmpeg',
        logger: { info: () => undefined, warn: () => undefined },
        maxSessions: options.maxSessions ?? 4,
        talk: {
            beginTalk: async (sessionId) => {
                const route = callState === 'idle' ? 'sdk' : 'sip';
                const res = arbiter.acquire(apiTalkOwner(sessionId), route);
                if (!res.ok) {
                    throw apiError(409, 'talk_busy', `Talk busy by ${res.currentOwner}`, { owner: res.currentOwner });
                }
                if (callState === 'ring') {
                    callState = 'onCall';
                    answerCount += 1;
                }
                return arbiter.status();
            },
            onUplinkPcmu: () => undefined,
            endTalk: (sessionId, reason) => {
                arbiter.release(apiTalkOwner(sessionId), reason);
            },
            talkStatus: () => arbiter.status(),
            onSessionOpened: (id) => openedSessions.push(id),
            onSessionClosed: (id) => closedSessions.push(id),
        },
    });

    managerRef.current = manager;

    const backend: LocalApiBackend = {
        status: () => ({
            ok: true,
            registration: { state: 'registered', number: '10010110001' },
            call: { state: callState },
            talk: arbiter.status(),
            locks: [],
            api: { bindAddress: '127.0.0.1', port: 0, tls: false },
        }),
        answer: async () => ({ ok: true, state: 'onCall' }),
        reject: async () => ({ ok: true, state: 'idle' }),
        hangup: async () => ({ ok: true, state: 'idle' }),
        unlock: async () => undefined,
        snapshot: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        streamInfo: () => ({ rtsp: { main: '', sub: '' }, webrtc: '/api/v1/webrtc/sessions' }),
        createWebRtcSession: (req, ctx) => manager.createSession(req, ctx),
        deleteWebRtcSession: (id, ctx) => manager.deleteSession(id, ctx),
        closeWebRtcSessionsForToken: (tokenId) => manager.closeSessionsForToken(tokenId),
        closeAllWebRtcSessions: () => manager.closeAll(),
    };

    const server = new LocalApiServer({
        bindAddress: '127.0.0.1',
        port: 0,
        allowLoopback: options.allowLoopback ?? false,
        tokens,
        events,
        backend,
        logger: { info: () => undefined, warn: () => undefined },
        version: '0.2.0',
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}/api/v1`;
    return {
        server,
        tokens,
        events,
        hub,
        arbiter,
        manager,
        base,
        talkEvents,
        openedSessions,
        closedSessions,
        setCallState: (s: 'idle' | 'ring' | 'onCall') => {
            callState = s;
        },
        getAnswerCount: () => answerCount,
    };
}

test('WebRTC auth scopes: read for recvonly, read+talk for sendrecv, loopback view-only', async (t) => {
    const h = await setupHarness({ allowLoopback: true });
    t.after(() => h.server.stop());

    const offerRecv = await makeClientOffer('recvonly');
    const offerSend = await makeClientOffer('sendrecv');

    const reader = h.tokens.create('reader', ['read']);
    const talker = h.tokens.create('talker', ['read', 'talk']);
    const controller = h.tokens.create('controller', ['control']);
    const admin = h.tokens.create('admin', ['admin']);
    h.tokens.dismissReveal();

    const post = (body: unknown, token?: string) =>
        fetch(`${h.base}/webrtc/sessions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(body),
        });

    // Unauthenticated loopback: recvonly allowed, sendrecv rejected (401)
    const loopRecv = await post({ sdp: offerRecv, video: 'sub', audio: 'recvonly' });
    assert.equal(loopRecv.status, 201);
    const loopData = (await loopRecv.json()) as { id: string; sdp: string; talk: { owner: string; route: string } };
    assert.match(loopData.id, /^rtc_/);
    assert.ok(loopData.sdp.includes('a=candidate:'));
    assert.deepEqual(loopData.talk, { owner: 'none', route: 'none' });

    const loopSend = await post({ sdp: offerSend, audio: 'sendrecv' });
    assert.equal(loopSend.status, 401);

    // Control-only cannot view
    const ctrlRes = await post({ sdp: offerRecv }, controller.token);
    assert.equal(ctrlRes.status, 403);

    // Read-only cannot sendrecv
    const readSend = await post({ sdp: offerSend, audio: 'sendrecv' }, reader.token);
    assert.equal(readSend.status, 403);

    // Read+talk can sendrecv
    const talkRes = await post({ sdp: offerSend, video: 'main', audio: 'sendrecv' }, talker.token);
    assert.equal(talkRes.status, 201);
    const talkData = (await talkRes.json()) as { id: string; talk: { owner: string; route: string } };
    assert.equal(talkData.talk.owner, `api:${talkData.id}`);
    assert.equal(talkData.talk.route, 'sdk');

    // Second sendrecv gets 409 talk_busy with current owner
    const busyRes = await post({ sdp: offerSend, audio: 'sendrecv' }, admin.token);
    assert.equal(busyRes.status, 409);
    const busyBody = (await busyRes.json()) as { error: { code: string; details?: { owner?: string } } };
    assert.equal(busyBody.error.code, 'talk_busy');
    assert.equal(busyBody.error.details?.owner, `api:${talkData.id}`);

    // Reader cannot delete talker's session (403); admin can (200)
    const forbidDel = await fetch(`${h.base}/webrtc/sessions/${talkData.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${reader.token}` },
    });
    assert.equal(forbidDel.status, 403);

    const adminDel = await fetch(`${h.base}/webrtc/sessions/${talkData.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${admin.token}` },
    });
    assert.equal(adminDel.status, 200);
    assert.deepEqual(h.arbiter.status(), { owner: 'none', route: 'none' });
});

test('WebRTC session cap (429), 503 media_unavailable rollback, and token-revoke teardown', async (t) => {
    const h = await setupHarness({ maxSessions: 2 });
    t.after(() => h.server.stop());

    const offerRecv = await makeClientOffer('recvonly');
    const offerSend = await makeClientOffer('sendrecv');
    const t1 = h.tokens.create('t1', ['read', 'talk']);
    const t2 = h.tokens.create('t2', ['read', 'talk']);
    h.tokens.dismissReveal();

    // 503 media_unavailable rolls back acquired talk lease cleanly
    h.hub.failWithUnavailable = true;
    const unavail = await fetch(`${h.base}/webrtc/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t1.token}` },
        body: JSON.stringify({ sdp: offerSend, audio: 'sendrecv' }),
    });
    assert.equal(unavail.status, 503);
    assert.deepEqual(h.arbiter.status(), { owner: 'none', route: 'none' });
    h.hub.failWithUnavailable = false;

    // Fill cap to 2
    const s1 = await fetch(`${h.base}/webrtc/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t1.token}` },
        body: JSON.stringify({ sdp: offerSend, audio: 'sendrecv' }),
    });
    assert.equal(s1.status, 201);
    const s2 = await fetch(`${h.base}/webrtc/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t2.token}` },
        body: JSON.stringify({ sdp: offerRecv, audio: 'recvonly' }),
    });
    assert.equal(s2.status, 201);
    assert.equal(h.manager.sessionCount, 2);
    assert.equal(h.hub.count('sub'), 2);

    // 3rd session hits 429
    const s3 = await fetch(`${h.base}/webrtc/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t2.token}` },
        body: JSON.stringify({ sdp: offerRecv, audio: 'recvonly' }),
    });
    assert.equal(s3.status, 429);

    // Revoking t1 closes t1's session and releases its talk lease while keeping t2 alive
    h.tokens.revoke(t1.record.id);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.manager.sessionCount, 1);
    assert.equal(h.hub.count('sub'), 1);
    assert.deepEqual(h.arbiter.status(), { owner: 'none', route: 'none' });
});

test('Ringing behavior: recvonly does not answer; sendrecv answers via SIP; HomeKit preempts API talk', async (t) => {
    const h = await setupHarness();
    t.after(() => h.server.stop());

    const offerRecv = await makeClientOffer('recvonly');
    const offerSend = await makeClientOffer('sendrecv');
    const tok = h.tokens.create('mobile-app', ['read', 'talk']);
    h.tokens.dismissReveal();

    h.setCallState('ring');
    const viewOnly = await fetch(`${h.base}/webrtc/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.token}` },
        body: JSON.stringify({ sdp: offerRecv, audio: 'recvonly' }),
    });
    assert.equal(viewOnly.status, 201);
    assert.equal(h.getAnswerCount(), 0);

    const talkRes = await fetch(`${h.base}/webrtc/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok.token}` },
        body: JSON.stringify({ sdp: offerSend, audio: 'sendrecv' }),
    });
    assert.equal(talkRes.status, 201);
    assert.equal(h.getAnswerCount(), 1);
    const talkBody = (await talkRes.json()) as { id: string; talk: { owner: string; route: string } };
    assert.equal(talkBody.talk.route, 'sip');

    // HomeKit preempts API talk: video sessions stay open, talk owner becomes homekit
    const hk = h.arbiter.acquire('homekit', 'sip');
    assert.deepEqual(hk, { ok: true, preemptedSessionId: talkBody.id });
    assert.equal(h.manager.sessionCount, 2);
    assert.equal(h.talkEvents.at(-1)?.reason, 'preempted by HomeKit');
});
