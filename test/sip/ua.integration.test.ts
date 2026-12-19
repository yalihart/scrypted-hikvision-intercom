import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import { IndoorSipUa } from '../../src/sip/ua';
import { parseSip } from '../../src/sip/message';
import type { IndoorSipConfig } from '../../src/sip/types';

function fixture(name: string): string {
    return fs.readFileSync(path.join(__dirname, '../fixtures/sip', name), 'utf8');
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

test('integrates REGISTER digest and INVITE/CANCEL against a fake registrar', async (t) => {
    const registrar = createSocket('udp4');
    const received: string[] = [];
    const logs: string[] = [];
    await new Promise<void>((resolve) => registrar.bind(0, '127.0.0.1', resolve));
    const registrarPort = registrar.address().port;

    const config: IndoorSipConfig = {
        enabled: true,
        number: '10010110001',
        password: 'test-password',
        bindAddress: '127.0.0.1',
        bindPort: 0 as unknown as number, // replaced after we pick a port via UA bind — UA uses config.bindPort
        contactAddress: '127.0.0.1',
        registrarHost: '127.0.0.1',
        registrarPort,
        expiresSec: 600,
        refreshSec: 30,
        displayName: 'Scrypted',
        userAgent: 'eXosip/3.6.0',
        regDevName: 'Scrypted',
        regDevSerial: 'Q12345678',
        regDevMac: '00:0c:29:12:12:12',
    };

    // Bind a scratch socket to pick a free UA port, then close it.
    const scratch = createSocket('udp4');
    await new Promise<void>((resolve) => scratch.bind(0, '127.0.0.1', resolve));
    config.bindPort = scratch.address().port;
    await new Promise<void>((resolve) => scratch.close(() => resolve()));

    const uaEvents: string[] = [];
    const ua = new IndoorSipUa(config, {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        debug: (m) => logs.push(m),
    });
    ua.onEvent((event) => uaEvents.push(event));

    let uaAddr: { address: string; port: number } | undefined;
    registrar.on('message', (buf, rinfo) => {
        uaAddr = { address: rinfo.address, port: rinfo.port };
        const raw = buf.toString('utf8');
        received.push(raw);
        const message = parseSip(raw);
        if (message.kind === 'request' && message.method === 'REGISTER') {
            const hasAuth = /Authorization:/i.test(raw);
            const cseq = raw.match(/CSeq:\s*(\d+)/i)?.[1] ?? '1';
            const callId = raw.match(/Call-ID:\s*(\S+)/i)?.[1] ?? 'x';
            const via = raw.match(/Via:\s*(.+)/i)?.[1]?.trim() ?? '';
            const from = raw.match(/From:\s*(.+)/i)?.[1]?.trim() ?? '';
            const to = raw.match(/To:\s*(.+)/i)?.[1]?.trim() ?? '';
            if (!hasAuth) {
                const res = [
                    'SIP/2.0 401 Unauthorized',
                    `Via: ${via}`,
                    `From: ${from}`,
                    `To: ${to}`,
                    `Call-ID: ${callId}`,
                    `CSeq: ${cseq} REGISTER`,
                    'WWW-Authenticate: Digest realm="HKVS_S", nonce="n1", algorithm=MD5',
                    'Content-Length: 0',
                    '',
                    '',
                ].join('\r\n');
                registrar.send(res, rinfo.port, rinfo.address);
            } else {
                const res = [
                    'SIP/2.0 200 OK',
                    `Via: ${via}`,
                    `From: ${from}`,
                    `To: ${to}`,
                    `Call-ID: ${callId}`,
                    `CSeq: ${cseq} REGISTER`,
                    'Content-Length: 0',
                    '',
                    '',
                ].join('\r\n');
                registrar.send(res, rinfo.port, rinfo.address);
            }
        }
    });

    t.after(async () => {
        await ua.stop();
        await new Promise<void>((resolve) => registrar.close(() => resolve()));
    });

    await ua.start();
    const deadline = Date.now() + 3000;
    while (ua.registerState !== 'registered' && Date.now() < deadline) await wait(20);
    assert.equal(ua.registerState, 'registered');
    assert.ok(received.some((r) => r.startsWith('REGISTER') && /Authorization:/i.test(r)));
    assert.equal(logs.join('\n').includes('test-password'), false);
    assert.ok(uaAddr);

    const invite = fixture('invite.sip')
        .replace(/192\.168\.1\.50:5061/g, `127.0.0.1:${config.bindPort}`)
        .replace(/192\.168\.1\.20:5065/g, `127.0.0.1:${registrarPort}`)
        .replace(/192\.168\.1\.20/g, '127.0.0.1');
    registrar.send(invite.replace(/\n/g, '\r\n').replace(/\r\r\n/g, '\r\n'), uaAddr!.port, uaAddr!.address);

    const callState = () => ua.callState;
    const ringDeadline = Date.now() + 2000;
    while (callState() !== 'ring' && Date.now() < ringDeadline) await wait(20);
    assert.equal(callState(), 'ring');
    assert.ok(uaEvents.includes('ring'));

    const cancel = fixture('cancel.sip')
        .replace(/192\.168\.1\.50:5061/g, `127.0.0.1:${config.bindPort}`)
        .replace(/192\.168\.1\.20:5065/g, `127.0.0.1:${registrarPort}`)
        .replace(/192\.168\.1\.20/g, '127.0.0.1');
    registrar.send(cancel.replace(/\n/g, '\r\n').replace(/\r\r\n/g, '\r\n'), uaAddr!.port, uaAddr!.address);

    const idleDeadline = Date.now() + 2000;
    while (callState() !== 'idle' && Date.now() < idleDeadline) await wait(20);
    assert.equal(callState(), 'idle');
    assert.ok(uaEvents.includes('cleared'));
});
