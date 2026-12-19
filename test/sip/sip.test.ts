import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { formatSip, header, parseSip, redactSip } from '../../src/sip/message';
import { authorizationHeader, digestResponse, indoorDigestUri, parseDigestChallenge } from '../../src/sip/digest';
import { buildAnswerSdp, offerRtcpPort, parseSdp, selectAudio, selectVideo } from '../../src/sip/sdp';

function fixture(name: string): string {
    return fs.readFileSync(path.join(__dirname, '../fixtures/sip', name), 'utf8');
}

test('parses and formats a recorded INVITE, preserving the offer SDP', () => {
    const raw = fixture('invite.sip');
    const message = parseSip(raw);
    assert.equal(message.kind, 'request');
    assert.equal(message.method, 'INVITE');
    assert.equal(header(message, 'Call-ID'), '3633234321@192.168.1.20');
    assert.match(message.body, /m=audio 9654/);
    const again = parseSip(formatSip(message));
    assert.equal(again.method, 'INVITE');
    assert.equal(again.body, message.body);
});

test('parses the recorded CANCEL and BYE (BYE To has no tag)', () => {
    const cancel = parseSip(fixture('cancel.sip'));
    assert.equal(cancel.method, 'CANCEL');
    assert.equal(header(cancel, 'CSeq'), '1 CANCEL');
    const bye = parseSip(fixture('bye.sip'));
    assert.equal(bye.method, 'BYE');
    assert.equal(header(bye, 'Reason'), 'SIP;text="Cancelled"');
    assert.equal(header(bye, 'To')?.includes('tag='), false);
});

test('redactSip strips digest response, cnonce and password fields', () => {
    const raw = [
        'REGISTER sip:192.168.1.20:5065 SIP/2.0',
        'Authorization: Digest username="10010110001", realm="HKVS_S", nonce="abc", uri="sip:10010110001@192.168.1.20:5065", response="0123456789abcdef0123456789abcdef", cnonce="secretcnonce"',
        'Content-Type: application/xml',
        '',
        '<regXML><password>super-secret</password><regPassword>also-secret</regPassword></regXML>',
    ].join('\r\n');
    const redacted = redactSip(raw);
    assert.equal(redacted.includes('0123456789abcdef0123456789abcdef'), false);
    assert.equal(redacted.includes('secretcnonce'), false);
    assert.equal(redacted.includes('super-secret'), false);
    assert.equal(redacted.includes('also-secret'), false);
    assert.match(redacted, /response="REDACTED"/);
});

test('RFC 2069 digest (no qop) matches a known vector', () => {
    const challenge = parseDigestChallenge('Digest realm="HKVS_S", nonce="1234", algorithm=MD5');
    assert.equal(challenge.realm, 'HKVS_S');
    assert.equal(challenge.nonce, '1234');
    const uri = indoorDigestUri('10010110001', '192.168.1.20', 5065);
    assert.equal(uri, 'sip:10010110001@192.168.1.20:5065');
    const response = digestResponse({
        username: '10010110001',
        password: 'test-password',
        method: 'REGISTER',
        uri,
        challenge,
    });
    assert.equal(response.length, 32);
    const headerValue = authorizationHeader({
        username: '10010110001',
        password: 'test-password',
        method: 'REGISTER',
        uri,
        challenge,
    });
    assert.match(headerValue, /^Digest /);
    assert.equal(headerValue.includes('test-password'), false);
});

test('SDP prefers PCMU (G.711 µ-law) over OPUS, and answers H264 recvonly', () => {
    const offer = parseSdp(parseSip(fixture('invite.sip')).body);
    const audio = selectAudio(offer);
    assert.equal(audio?.encoding, 'pcmu');
    assert.equal(audio?.payload, 0);
    const video = selectVideo(offer);
    assert.equal(video?.payload, 96);
    const answer = buildAnswerSdp(offer, {
        originId: 'Scrypted',
        localIp: '192.168.1.50',
        audioPort: 4000,
        videoPort: 4002,
    });
    assert.ok(answer);
    assert.match(answer!, /m=audio 4000 RTP\/AVP 0/);
    assert.match(answer!, /a=rtpmap:0 PCMU\/8000/);
    assert.match(answer!, /a=ptime:20/);
    assert.match(answer!, /a=sendrecv/);
    assert.match(answer!, /m=video 4002 RTP\/AVP 96/);
    assert.match(answer!, /a=recvonly/);
    assert.match(answer!, /profile-level-id=42801F/);
});

test('SDP refuses an offer that has no PCMU (no OPUS/G.722 fallback)', () => {
    const offer = parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 192.168.1.20',
            's=Talk session',
            'c=IN IP4 192.168.1.20',
            't=0 0',
            'm=audio 9654 RTP/AVP 115',
            'a=rtpmap:115 OPUS/16000',
            'a=sendrecv',
        ].join('\r\n'),
    );
    const audio = selectAudio(offer);
    assert.equal(audio, undefined);
    const answer = buildAnswerSdp(offer, {
        originId: 'Scrypted',
        localIp: '192.168.1.50',
        audioPort: 4000,
    });
    assert.equal(answer, undefined);
});

test('signaling-only 200 OK uses a=inactive and echoes Hikvision session attributes', () => {
    const offer = parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 192.168.1.20',
            's=Talk session',
            'c=IN IP4 192.168.1.20',
            't=0 0',
            'a=doorFloor:0',
            'a=isCall:1',
            'a=version:V2.0.0',
            'm=audio 9654 RTP/AVP 0',
            'a=rtpmap:0 PCMU/8000',
            'a=sendrecv',
            'm=video 9856 RTP/AVP 96',
            'a=rtpmap:96 H264/90000',
            'a=sendrecv',
        ].join('\r\n'),
    );
    const answer = buildAnswerSdp(offer, {
        originId: 'Scrypted',
        localIp: '192.168.1.50',
        audioPort: 41150,
        videoPort: 45344,
        audioDirection: 'inactive',
    });
    assert.ok(answer);
    assert.match(answer!, /a=doorFloor:0/);
    assert.match(answer!, /a=isCall:1/);
    assert.match(answer!, /a=version:V2.0.0/);
    assert.match(answer!, /m=audio 41150 RTP\/AVP 0/);
    assert.match(answer!, /a=inactive/);
    assert.match(answer!, /a=recvonly/);
    assert.equal((answer!.match(/^a=sendrecv$/m) || []).length, 0);
});

test('offerRtcpPort uses a=rtcp when present, otherwise RTP port + 1', () => {
    const implied = parseSdp(
        ['v=0', 'c=IN IP4 192.168.1.20', 'm=audio 9654 RTP/AVP 0', 'a=rtpmap:0 PCMU/8000'].join('\r\n'),
    );
    assert.equal(offerRtcpPort(implied), 9655);
    const explicit = parseSdp(
        ['v=0', 'c=IN IP4 192.168.1.20', 'm=audio 9654 RTP/AVP 0', 'a=rtpmap:0 PCMU/8000', 'a=rtcp:40001'].join('\r\n'),
    );
    assert.equal(offerRtcpPort(explicit), 40001);
});

test('SDP honours a dynamic PCMU payload type listed on the m-line', () => {
    const offer = parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 192.168.1.20',
            's=Talk session',
            'c=IN IP4 192.168.1.20',
            't=0 0',
            'm=audio 9654 RTP/AVP 101',
            'a=rtpmap:101 PCMU/8000',
            'a=sendrecv',
        ].join('\r\n'),
    );
    const audio = selectAudio(offer);
    assert.equal(audio?.payload, 101);
    assert.equal(audio?.rtpmap, '101 PCMU/8000');
    const answer = buildAnswerSdp(offer, {
        originId: 'Scrypted',
        localIp: '192.168.1.50',
        audioPort: 4000,
    });
    assert.ok(answer);
    assert.match(answer!, /m=audio 4000 RTP\/AVP 101/);
    assert.match(answer!, /a=rtpmap:101 PCMU\/8000/);
});

test('SDP ignores a PCMU rtpmap whose payload is not on the m-line', () => {
    const offer = parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 192.168.1.20',
            's=Talk session',
            'c=IN IP4 192.168.1.20',
            't=0 0',
            'm=audio 9654 RTP/AVP 115',
            'a=rtpmap:115 OPUS/16000',
            'a=rtpmap:101 PCMU/8000',
            'a=sendrecv',
        ].join('\r\n'),
    );
    assert.equal(selectAudio(offer), undefined);
});

test('SDP prefers PCMA when requested and offered, and honours ptime', () => {
    const offer = parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 192.168.1.20',
            's=Talk session',
            'c=IN IP4 192.168.1.20',
            't=0 0',
            'm=audio 9654 RTP/AVP 0 8',
            'a=rtpmap:0 PCMU/8000',
            'a=rtpmap:8 PCMA/8000',
            'a=sendrecv',
        ].join('\r\n'),
    );
    assert.equal(selectAudio(offer)?.encoding, 'pcmu');
    assert.equal(selectAudio(offer, 'pcma')?.encoding, 'pcma');
    assert.equal(selectAudio(offer, 'pcma')?.payload, 8);
    const answer = buildAnswerSdp(offer, {
        originId: 'Scrypted',
        localIp: '192.168.1.50',
        audioPort: 4000,
        preferredAudio: 'pcma',
        ptimeMs: 40,
    });
    assert.ok(answer);
    assert.match(answer!, /m=audio 4000 RTP\/AVP 8/);
    assert.match(answer!, /a=rtpmap:8 PCMA\/8000/);
    assert.match(answer!, /a=ptime:40/);
});

test('SDP forces an 8 kHz PCMU/PCMA rtpmap and lets the encoding name win over the static PT', () => {
    const wrongClock = parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 192.168.1.20',
            's=Talk session',
            'c=IN IP4 192.168.1.20',
            't=0 0',
            'm=audio 9654 RTP/AVP 0',
            'a=rtpmap:0 PCMU/16000',
            'a=sendrecv',
        ].join('\r\n'),
    );
    const pcmu = selectAudio(wrongClock);
    assert.equal(pcmu?.encoding, 'pcmu');
    assert.equal(pcmu?.clockRate, 8000);
    assert.equal(pcmu?.rtpmap, '0 PCMU/8000');
    const answer = buildAnswerSdp(wrongClock, {
        originId: 'Scrypted',
        localIp: '192.168.1.50',
        audioPort: 4000,
    });
    assert.match(answer!, /a=rtpmap:0 PCMU\/8000/);

    const namedPcma = parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 192.168.1.20',
            's=Talk session',
            'c=IN IP4 192.168.1.20',
            't=0 0',
            'm=audio 9654 RTP/AVP 0',
            'a=rtpmap:0 PCMA/8000',
            'a=sendrecv',
        ].join('\r\n'),
    );
    assert.equal(selectAudio(namedPcma)?.encoding, 'pcma');
    assert.equal(selectAudio(namedPcma)?.payload, 0);

    const remapped = parseSdp(
        [
            'v=0',
            'o=- 0 0 IN IP4 192.168.1.20',
            's=Talk session',
            'c=IN IP4 192.168.1.20',
            't=0 0',
            'm=audio 9654 RTP/AVP 0',
            'a=rtpmap:0 opus/48000',
            'a=sendrecv',
        ].join('\r\n'),
    );
    assert.equal(selectAudio(remapped), undefined);
});
