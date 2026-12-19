import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CallDialogs } from '../../src/sip/dialog';
import { header, parseSip, redactSip } from '../../src/sip/message';
import { buildRegister, RegistrationMachine } from '../../src/sip/register';
import type { IndoorSipConfig } from '../../src/sip/types';

function fixture(name: string): string {
    return fs.readFileSync(path.join(__dirname, '../fixtures/sip', name), 'utf8');
}

const config: IndoorSipConfig = {
    enabled: true,
    number: '10010110001',
    password: 'test-password',
    bindAddress: '0.0.0.0',
    bindPort: 5061,
    contactAddress: '192.168.1.50',
    registrarHost: '192.168.1.20',
    registrarPort: 5065,
    expiresSec: 600,
    refreshSec: 30,
    displayName: 'Scrypted',
    userAgent: 'eXosip/3.6.0',
    regDevName: 'Scrypted',
    regDevSerial: 'Q12345678',
    regDevMac: '00:0c:29:12:12:12',
};

test('buildRegister uses application/xml and does not embed the password', () => {
    const raw = buildRegister(config, {
        contactHost: '192.168.1.50',
        cseq: 1,
        expires: 600,
        callId: 'call-1',
        fromTag: 'from-1',
        branch: 'branch-1',
    });
    assert.match(raw, /REGISTER sip:192\.168\.1\.20:5065 SIP\/2\.0/);
    assert.match(raw, /Content-Type: application\/xml/);
    assert.match(raw, /<regDevSerial>Q12345678<\/regDevSerial>/);
    assert.equal(raw.includes('test-password'), false);
});

test('registration challenges, then registers, then refreshes', () => {
    const sent: string[] = [];
    let hex = 0;
    const machine = new RegistrationMachine(
        config,
        '192.168.1.50',
        {
            send: (raw) => sent.push(raw),
            randomHex: (n) => {
                hex += 1;
                return (hex.toString(16) + '0'.repeat(n)).slice(0, n);
            },
        },
        { info: () => undefined, warn: () => undefined },
    );
    machine.start(1_000);
    assert.equal(machine.state, 'registering');
    assert.equal(sent.length, 1);
    const callId = header(parseSip(sent[0]), 'Call-ID') ?? '';
    const challenge = parseSip(
        [
            'SIP/2.0 401 Unauthorized',
            'WWW-Authenticate: Digest realm="HKVS_S", nonce="abcd", algorithm=MD5',
            'CSeq: 1 REGISTER',
            `Call-ID: ${callId}`,
            'Content-Length: 0',
            '',
            '',
        ].join('\r\n'),
    );
    assert.equal(machine.handleResponse(challenge, 1_100), true);
    assert.equal(machine.state, 'authenticating');
    assert.equal(sent.length, 2);
    assert.match(sent[1], /Authorization: Digest /);
    assert.equal(sent[1].includes('test-password'), false);
    assert.match(redactSip(sent[1]), /response="REDACTED"/);
    const ok = parseSip(
        ['SIP/2.0 200 OK', 'CSeq: 2 REGISTER', `Call-ID: ${callId}`, 'Content-Length: 0', '', ''].join('\r\n'),
    );
    assert.equal(machine.handleResponse(ok, 1_200), true);
    assert.equal(machine.state, 'registered');
    const before = sent.length;
    machine.tick(1_200 + 30_000);
    assert.ok(sent.length > before);
});

test('INVITE is answered with 100 then 180, CANCEL yields 200 and 487, and the ring clears', () => {
    const dialogs = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 't'.repeat(n));
    const invite = parseSip(fixture('invite.sip'));
    const ringing = dialogs.handleRequest(invite, { host: '192.168.1.20', port: 5065 });
    assert.equal(ringing.event, 'ring');
    assert.equal(dialogs.callState, 'ring');
    assert.equal(ringing.responses.length, 2);
    assert.match(ringing.responses[0].raw, /SIP\/2\.0 100 Trying/);
    assert.match(ringing.responses[1].raw, /SIP\/2\.0 180 Ringing/);
    assert.match(ringing.responses[1].raw, /tag=t{10}/);
    const cancel = parseSip(fixture('cancel.sip'));
    const cleared = dialogs.handleRequest(cancel, { host: '192.168.1.20', port: 5065 });
    assert.equal(cleared.event, 'cleared');
    assert.equal(dialogs.callState, 'idle');
    assert.ok(cleared.responses.some((r) => /SIP\/2\.0 200 OK/.test(r.raw)));
    assert.ok(cleared.responses.some((r) => /SIP\/2\.0 487 Request Terminated/.test(r.raw)));
});

test('BYE after a cancel is answered 481 because the dialog is already gone', () => {
    const dialogs = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'x'.repeat(n));
    dialogs.handleRequest(parseSip(fixture('invite.sip')), { host: '192.168.1.20', port: 5065 });
    dialogs.handleRequest(parseSip(fixture('cancel.sip')), { host: '192.168.1.20', port: 5065 });
    const bye = dialogs.handleRequest(parseSip(fixture('bye.sip')), { host: '192.168.1.20', port: 5065 });
    assert.equal(dialogs.callState, 'idle');
    assert.match(bye.responses[0].raw, /SIP\/2\.0 481 /);
});

test('answer is 200 with SDP and hangup sends BYE; reject is 603 Decline', () => {
    const dialogs = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'a'.repeat(n));
    dialogs.handleRequest(parseSip(fixture('invite.sip')), { host: '192.168.1.20', port: 5065 });
    const answered = dialogs.answer('v=0\r\no=- 0 0 IN IP4 192.168.1.50\r\n');
    assert.equal(answered?.event, 'answered');
    assert.match(answered!.responses[0].raw, /SIP\/2\.0 200 OK/);
    assert.match(answered!.responses[0].raw, /Content-Type: application\/sdp/);
    assert.equal(dialogs.callState, 'onCall');
    const hangup = dialogs.hangup();
    assert.equal(hangup?.event, 'hangup');
    assert.match(hangup!.responses[0].raw, /^BYE /m);
    assert.equal(dialogs.callState, 'idle');

    const rejector = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'b'.repeat(n));
    rejector.handleRequest(parseSip(fixture('invite.sip')), { host: '192.168.1.20', port: 5065 });
    const rejected = rejector.reject();
    assert.equal(rejected?.event, 'cleared');
    assert.match(rejected!.responses[0].raw, /SIP\/2\.0 603 Decline/);
});

test('beginTerminate while ringing sends 603 Decline, not CANCEL; BYE only after answer', () => {
    const dialogs = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'c'.repeat(n));
    dialogs.handleRequest(parseSip(fixture('invite.sip')), { host: '192.168.1.20', port: 5065 });
    const declined = dialogs.beginTerminate();
    assert.equal(declined?.event, 'cleared');
    assert.match(declined!.responses[0].raw, /SIP\/2\.0 603 Decline/);
    assert.equal(
        declined!.responses.some((r) => /^CANCEL /m.test(r.raw)),
        false,
    );
    assert.equal(dialogs.callState, 'idle');

    const onCall = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'd'.repeat(n));
    onCall.handleRequest(parseSip(fixture('invite.sip')), { host: '192.168.1.20', port: 5065 });
    onCall.answer('v=0\r\no=- 0 0 IN IP4 192.168.1.50\r\n');
    const bye = onCall.beginTerminate();
    assert.match(bye!.responses[0].raw, /^BYE /m);
    assert.equal(
        bye!.responses.some((r) => /SIP\/2\.0 603 /.test(r.raw)),
        false,
    );
});

test('a late INVITE retransmit after reject or CANCEL does not re-ring', () => {
    const from = { host: '192.168.1.20', port: 5065 };
    const dialogs = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'e'.repeat(n));
    const invite = parseSip(fixture('invite.sip'));
    assert.equal(dialogs.handleRequest(invite, from).event, 'ring');
    const rejected = dialogs.reject();
    assert.match(rejected!.responses[0].raw, /SIP\/2\.0 603 Decline/);
    const late = dialogs.handleRequest(invite, from);
    assert.notEqual(late.event, 'ring');
    assert.equal(dialogs.callState, 'idle');
    assert.match(late.responses[0].raw, /SIP\/2\.0 603 Decline/);

    const afterCancel = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'f'.repeat(n));
    assert.equal(afterCancel.handleRequest(invite, from).event, 'ring');
    afterCancel.handleRequest(parseSip(fixture('cancel.sip')), from);
    const lateAfterCancel = afterCancel.handleRequest(invite, from);
    assert.notEqual(lateAfterCancel.event, 'ring');
    assert.ok(lateAfterCancel.responses.some((r) => /SIP\/2\.0 487 Request Terminated/.test(r.raw)));
});

test('a CANCEL received after answer leaves the call up and does not set remoteTerminated', () => {
    const from = { host: '192.168.1.20', port: 5065 };
    const dialogs = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'g'.repeat(n));
    dialogs.handleRequest(parseSip(fixture('invite.sip')), from);
    dialogs.answer('v=0\r\no=- 0 0 IN IP4 192.168.1.50\r\n');
    assert.equal(dialogs.callState, 'onCall');
    const cancelled = dialogs.handleRequest(parseSip(fixture('cancel.sip')), from);
    assert.notEqual(cancelled.event, 'cleared');
    assert.notEqual(cancelled.event, 'hangup');
    assert.equal(dialogs.callState, 'onCall');
    assert.equal(dialogs.remoteTerminated, false);
});

test('beginTerminate resets a stale remoteTerminated flag', () => {
    const from = { host: '192.168.1.20', port: 5065 };
    const dialogs = new CallDialogs('<sip:10010110001@192.168.1.50:5061>', (n) => 'h'.repeat(n));
    dialogs.handleRequest(parseSip(fixture('invite.sip')), from);
    dialogs.handleRequest(parseSip(fixture('cancel.sip')), from);
    assert.equal(dialogs.remoteTerminated, true);
    dialogs.beginTerminate();
    assert.equal(dialogs.remoteTerminated, false);
});

test('an unsupported digest algorithm fails registration and backs off', () => {
    const sent: string[] = [];
    const warnings: string[] = [];
    let hex = 0;
    const machine = new RegistrationMachine(
        config,
        '192.168.1.50',
        {
            send: (raw) => sent.push(raw),
            randomHex: (n) => {
                hex += 1;
                return (hex.toString(16) + '0'.repeat(n)).slice(0, n);
            },
        },
        { info: () => undefined, warn: (m) => warnings.push(m) },
    );
    const now = 1_000;
    machine.start(now);
    assert.equal(machine.state, 'registering');
    const callId = header(parseSip(sent[0]), 'Call-ID') ?? '';
    const challenge = parseSip(
        [
            'SIP/2.0 401 Unauthorized',
            'WWW-Authenticate: Digest realm="HKVS_S", nonce="abcd", algorithm=SHA-256',
            'CSeq: 1 REGISTER',
            `Call-ID: ${callId}`,
            'Content-Length: 0',
            '',
            '',
        ].join('\r\n'),
    );
    assert.equal(machine.handleResponse(challenge, now + 100), true);
    assert.equal(machine.state, 'failed');
    assert.equal(sent.length, 1);
    assert.ok(warnings.some((w) => /unsupported digest|challenge failed/i.test(w)));
    machine.tick(now + 100 + 4_999);
    assert.equal(sent.length, 1);
    machine.tick(now + 100 + 5_000);
    assert.ok(sent.length > 1);
    assert.equal(/Authorization:/i.test(sent[sent.length - 1]), false);
    assert.equal(machine.state, 'registering');
});
