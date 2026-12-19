// Regression tests from the 0.2.0 SIP audit. Loopback only (127.0.0.x); never contacts the LAN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket, type Socket } from 'node:dgram';
import { randomBytes } from 'node:crypto';
import { IndoorSipUa } from '../../src/sip/ua';
import { parseSip } from '../../src/sip/message';
import { parseDigestChallenge, authorizationHeader } from '../../src/sip/digest';
import { parseSdp, offerDestinations, mediaDestinationAllowed } from '../../src/sip/sdp';
import { startRtpBridge } from '../../src/sip/rtp-bridge';
import type { IndoorSipConfig } from '../../src/sip/types';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function bound(addr = '127.0.0.1'): Promise<Socket> {
    const s = createSocket('udp4');
    await new Promise<void>((r) => s.bind(0, addr, r));
    return s;
}

async function freePort(): Promise<number> {
    const s = await bound();
    const p = s.address().port;
    await new Promise<void>((r) => s.close(() => r()));
    return p;
}

function invite(callId: string, sdpIp = '127.0.0.1', branch = 'z9hG4bK-attacker'): string {
    return [
        'INVITE sip:10010110001@127.0.0.1:5061 SIP/2.0',
        `Via: SIP/2.0/UDP 127.0.0.1:5065;rport;branch=${branch}`,
        'From: "OUTDOOR STATION"<sip:10010100000@127.0.0.1>;tag=1',
        'To: <sip:10010110001@127.0.0.1:5061>',
        `Call-ID: ${callId}`,
        'CSeq: 1 INVITE',
        'Contact: <sip:10010100000@127.0.0.1:5065>',
        'Content-Type: application/sdp',
        '',
        `v=0\r\no=x 0 0 IN IP4 ${sdpIp}\r\ns=x\r\nc=IN IP4 ${sdpIp}\r\nt=0 0\r\nm=audio 9654 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n`,
    ].join('\r\n');
}

function simple(method: string, callId: string, branch = 'z9hG4bK-x'): string {
    return [
        `${method} sip:10010110001@127.0.0.1 SIP/2.0`,
        `Via: SIP/2.0/UDP 127.0.0.1:5065;branch=${branch}`,
        'From: <sip:a@127.0.0.1>;tag=9',
        'To: <sip:10010110001@127.0.0.1>',
        `Call-ID: ${callId}`,
        `CSeq: 1 ${method}`,
        '',
        '',
    ].join('\r\n');
}

async function harness() {
    const registrar = await bound('127.0.0.1');
    let registers = 0;
    registrar.on('message', () => registers++);
    const config: IndoorSipConfig = {
        enabled: true,
        number: '10010110001',
        password: 'pw',
        bindAddress: '127.0.0.1',
        bindPort: await freePort(),
        contactAddress: '127.0.0.1',
        registrarHost: '127.0.0.1',
        registrarPort: registrar.address().port,
        expiresSec: 600,
        refreshSec: 30,
        displayName: 'Scrypted',
        userAgent: 'eXosip/3.6.0',
        regDevName: 'Scrypted',
        regDevSerial: 'Q12345678',
        regDevMac: '00:0c:29:12:12:12',
    };
    const logs: string[] = [];
    const ua = new IndoorSipUa(config, { info: (m) => logs.push(m), warn: (m) => logs.push(m) });
    const events: string[] = [];
    ua.onEvent((e) => events.push(e));
    await ua.start();
    const attacker = await bound('127.0.0.9');
    const replies: string[] = [];
    attacker.on('message', (b) => replies.push(b.toString()));
    const registrarReplies: string[] = [];
    registrar.on('message', (b) => registrarReplies.push(b.toString()));
    const sendAttacker = (raw: string) => attacker.send(raw, config.bindPort, '127.0.0.1');
    const sendRegistrar = (raw: string) => registrar.send(raw, config.bindPort, '127.0.0.1');
    return {
        ua,
        events,
        logs,
        sendAttacker,
        sendRegistrar,
        replies,
        registrarReplies,
        config,
        registrar,
        attacker,
        registers: () => registers,
        close: async () => {
            await ua.stop();
            registrar.close();
            attacker.close();
        },
    };
}

test('H1: INVITE from a non-registrar IP is dropped', async () => {
    const h = await harness();
    try {
        h.sendAttacker(invite('spoof-1'));
        await wait(100);
        assert.deepEqual(h.events, []);
        assert.equal(h.replies.length, 0);
        assert.ok(h.logs.some((l) => /non-registrar/.test(l)));
    } finally {
        await h.close();
    }
});

test('H2: CANCEL with an unrelated Call-ID does not clear the real ring', async () => {
    const h = await harness();
    try {
        h.sendRegistrar(invite('real-call', '127.0.0.1', 'z9hG4bK-invite'));
        await wait(50);
        assert.deepEqual(h.events, ['ring']);
        h.sendRegistrar(simple('CANCEL', 'totally-different'));
        await wait(100);
        assert.deepEqual(h.events, ['ring']);
        assert.ok(h.registrarReplies.some((r) => r.startsWith('SIP/2.0 481')));
        assert.equal(h.ua.callState, 'ring');
    } finally {
        await h.close();
    }
});

test('H2: a BYE with an unrelated Call-ID does not end an answered call', async () => {
    const h = await harness();
    try {
        h.sendRegistrar(invite('real-call', '127.0.0.1', 'z9hG4bK-invite'));
        await wait(50);
        assert.equal(h.ua.answer('v=0\r\n'), true);
        h.sendRegistrar(simple('BYE', 'other'));
        await wait(100);
        assert.deepEqual(h.events, ['ring', 'answered']);
        assert.equal(h.ua.callState, 'onCall');
        assert.ok(h.registrarReplies.some((r) => r.startsWith('SIP/2.0 481')));
    } finally {
        await h.close();
    }
});

test('H3: a second INVITE with a different Call-ID is 486 Busy Here', async () => {
    const h = await harness();
    try {
        h.sendRegistrar(invite('real-call'));
        await wait(50);
        h.ua.answer('v=0\r\n');
        await wait(20);
        const before = h.ua.offerSdp;
        h.sendRegistrar(invite('attacker-call', '127.0.0.66'));
        await wait(100);
        assert.equal(h.ua.callState, 'onCall');
        assert.equal(h.ua.offerSdp, before);
        assert.ok(h.registrarReplies.some((r) => r.startsWith('SIP/2.0 486')));
        assert.ok(!h.events.includes('hangup'));
    } finally {
        await h.close();
    }
});

test('H3: a retransmitted INVITE with the same Call-ID does not emit a second ring', async () => {
    const h = await harness();
    try {
        h.sendRegistrar(invite('real-call', '127.0.0.1', 'z9hG4bK-invite'));
        await wait(50);
        h.sendRegistrar(invite('real-call', '127.0.0.1', 'z9hG4bK-invite'));
        await wait(50);
        assert.deepEqual(h.events, ['ring']);
        assert.equal(h.ua.callState, 'ring');
        const ringing = h.registrarReplies.filter((r) => r.startsWith('SIP/2.0 180'));
        assert.ok(ringing.length >= 2);
    } finally {
        await h.close();
    }
});

test('H1: spoofed REGISTER 401s and a 200 from a non-registrar host are ignored', async () => {
    const h = await harness();
    try {
        await wait(50);
        const before = h.registers();
        for (let i = 0; i < 50; i++) {
            h.sendAttacker(
                [
                    'SIP/2.0 401 Unauthorized',
                    'CSeq: 1 REGISTER',
                    `WWW-Authenticate: Digest realm="x", nonce="n${i}"`,
                    'Call-ID: bogus',
                    '',
                    '',
                ].join('\r\n'),
            );
        }
        await wait(200);
        const after = h.registers();
        assert.ok(after - before < 5, `registers sent: ${after - before}`);
        h.sendAttacker(['SIP/2.0 200 OK', 'CSeq: 9 REGISTER', 'Call-ID: bogus', '', ''].join('\r\n'));
        await wait(50);
        assert.notEqual(h.ua.registerState, 'registered');
    } finally {
        await h.close();
    }
});

test('L1: a throwing event listener does not escape the socket handler', async () => {
    const h = await harness();
    const caught: unknown[] = [];
    const handler = (e: unknown) => caught.push(e);
    process.prependListener('uncaughtException', handler);
    try {
        h.ua.onEvent(() => {
            throw new Error('listener boom');
        });
        h.sendRegistrar(invite('x'));
        await wait(100);
        assert.equal(caught.length, 0);
        assert.ok(h.logs.some((l) => /listener failed/.test(l)));
        assert.deepEqual(h.events, ['ring']);
    } finally {
        process.off('uncaughtException', handler);
        await h.close();
    }
});

test('FUZZ: parseSip / handleRequest survive random and oversized input', async () => {
    const h = await harness();
    try {
        let threw = 0;
        for (let i = 0; i < 20000; i++) {
            const kind = i % 4;
            let raw: string;
            if (kind === 0) raw = randomBytes(1 + (i % 1500)).toString('latin1');
            else if (kind === 1) raw = 'INVITE sip:a SIP/2.0\r\n' + 'X: ' + 'a'.repeat(i % 4000) + '\r\n\r\n';
            else if (kind === 2) raw = invite(String(i)).replace(/\r\n/g, ['\n', '\r', '\r\n\r\n', '\x00'][i % 4]!);
            else raw = invite(String(i)).slice(0, i % 600);
            try {
                parseSip(raw);
            } catch {
                threw++;
            }
        }
        for (let i = 0; i < 20; i++) h.sendRegistrar('INVITE sip:a SIP/2.0\r\nVia: ' + 'v'.repeat(60000) + '\r\n\r\n');
        h.sendRegistrar('\r\n\r\n');
        h.sendRegistrar('');
        h.sendRegistrar('SIP/2.0 999');
        await wait(300);
        assert.ok(threw > 0);
        const t0 = Date.now();
        try {
            parseSip('A ' + ' '.repeat(50000) + 'x' + ' '.repeat(50000) + 'SIP/2.0 x');
        } catch {
            // expected
        }
        try {
            parseDigestChallenge('Digest ' + 'a='.repeat(30000));
        } catch {
            // expected
        }
        parseSdp('a=rtpmap:' + '1'.repeat(50000) + ' x');
        assert.ok(Date.now() - t0 < 1000, `regex time ${Date.now() - t0}ms`);
    } finally {
        await h.close();
    }
});

test('M3: SDP c= hostnames and ffmpeg URL options are rejected', () => {
    const offer = parseSdp('v=0\r\nc=IN IP4 evil.example?localport=1&ttl=255\r\nm=audio 4000 RTP/AVP 0\r\n');
    assert.equal(offerDestinations(offer).ip, undefined);
    assert.equal(mediaDestinationAllowed('evil.example?localport=1&ttl=255', 4000, '192.168.1.20'), false);
    assert.equal(mediaDestinationAllowed('192.168.1.20', 9654, '192.168.1.20'), true);
    assert.equal(mediaDestinationAllowed('192.168.1.54', 9654, '192.168.1.20'), false);
    assert.equal(mediaDestinationAllowed('192.168.1.20', 80, '192.168.1.20'), false);
});

test('M3: startRtpBridge refuses a destination that is not the registrar', async () => {
    const offer = parseSdp('v=0\r\nc=IN IP4 192.168.1.54\r\nm=audio 9654 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n');
    await assert.rejects(
        () =>
            startRtpBridge(offer, {
                localIp: '127.0.0.1',
                ffmpegPath: 'ffmpeg',
                input: { inputArguments: ['-i', 'pipe:0'] },
                allowedDestIp: '192.168.1.20',
                spawnFn: (() => {
                    throw new Error('ffmpeg should not start');
                }) as unknown as typeof import('node:child_process').spawn,
            }),
        /not the registrar/,
    );
});

test('L3: digest qop list "auth-int,auth" prefers auth', () => {
    const c = parseDigestChallenge('Digest realm="r", nonce="n", qop="auth-int,auth"');
    assert.equal(c.qop, 'auth');
    const h = authorizationHeader({ username: 'u', password: 'p', method: 'REGISTER', uri: 'sip:x', challenge: c });
    assert.match(h, /qop=auth/);
    assert.doesNotMatch(h, /qop=auth-int/);
});

test('L3: algorithm SHA-256 is rejected', () => {
    const c = parseDigestChallenge('Digest realm="r", nonce="n", algorithm=SHA-256');
    assert.throws(
        () => authorizationHeader({ username: 'u', password: 'p', method: 'REGISTER', uri: 'sip:x', challenge: c }),
        /unsupported digest algorithm/,
    );
});
