import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpsRequest } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventLog } from '../../src/event-log';
import { LocalApiServer } from '../../src/local-api/server';
import {
    computeCertFingerprint,
    generateSelfSignedCert,
    normalizeTlsSans,
    resolveTlsMaterial,
    TLS_CERT_STORAGE_KEY,
} from '../../src/local-api/tls';
import { TokenStore } from '../../src/local-api/tokens';
import type { LocalApiBackend } from '../../src/local-api/types';
import { MemoryStorage } from '../helpers/scrypted';

function stubBackend(): LocalApiBackend {
    return {
        status: () => ({
            ok: true,
            registration: { state: 'registered' },
            call: { state: 'idle' },
            locks: [],
            api: { bindAddress: '127.0.0.1', port: 0, tls: true },
        }),
        answer: async () => ({ ok: true, state: 'onCall' }),
        reject: async () => ({ ok: true, state: 'idle' }),
        hangup: async () => ({ ok: true, state: 'idle' }),
        unlock: async () => undefined,
        snapshot: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        streamInfo: () => ({ rtsp: { main: '', sub: '' } }),
    };
}

function httpsGet(
    port: number,
    reqPath: string,
    headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = httpsRequest(
            {
                host: '127.0.0.1',
                port,
                method: 'GET',
                path: reqPath,
                headers,
                rejectUnauthorized: false,
            },
            (res) => {
                let body = '';
                res.on('data', (chunk) => (body += chunk));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
            },
        );
        req.on('error', reject);
        req.end();
    });
}

test('normalizeTlsSans includes localhost, 127.0.0.1, LAN IPv4 and allowed hosts', () => {
    const sans = normalizeTlsSans('192.168.1.50', ['doorbell.local', '192.168.1.53', 'bad host!']);
    assert.deepEqual(sans, [
        'DNS:doorbell.local',
        'DNS:localhost',
        'IP:127.0.0.1',
        'IP:192.168.1.50',
        'IP:192.168.1.53',
    ]);
});

test('resolveTlsMaterial returns undefined when disabled', () => {
    assert.equal(resolveTlsMaterial({ enabled: false }), undefined);
});

test('resolveTlsMaterial auto-generates, persists, reuses, and regenerates on SAN change', () => {
    const storage = new MemoryStorage();
    const first = resolveTlsMaterial({ enabled: true, lanIp: '192.168.1.50', storage });
    assert.ok(first);
    assert.equal(first.source, 'auto');
    assert.equal(first.fingerprintSha256, computeCertFingerprint(first.cert));
    assert.ok(storage.getItem(TLS_CERT_STORAGE_KEY));

    const second = resolveTlsMaterial({ enabled: true, lanIp: '192.168.1.50', storage });
    assert.ok(second);
    assert.equal(second.fingerprintSha256, first.fingerprintSha256);

    const third = resolveTlsMaterial({ enabled: true, lanIp: '192.168.1.53', storage });
    assert.ok(third);
    assert.notEqual(third.fingerprintSha256, first.fingerprintSha256);
});

test('resolveTlsMaterial loads custom cert/key paths and validates missing pair', () => {
    assert.throws(
        () => resolveTlsMaterial({ enabled: true, certPath: '/tmp/only-cert.pem' }),
        /Both TLS certificate path and private key path/,
    );
    const dir = mkdtempSync(path.join(os.tmpdir(), 'hik-tls-test-'));
    try {
        const generated = generateSelfSignedCert(['DNS:localhost', 'IP:127.0.0.1']);
        const certPath = path.join(dir, 'cert.pem');
        const keyPath = path.join(dir, 'key.pem');
        writeFileSync(certPath, generated.cert);
        writeFileSync(keyPath, generated.key);
        const loaded = resolveTlsMaterial({ enabled: true, certPath, keyPath });
        assert.ok(loaded);
        assert.equal(loaded.source, 'custom');
        assert.equal(loaded.fingerprintSha256, generated.fingerprintSha256);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('LocalApiServer serves HTTPS endpoints with TLS enabled and never logs private keys', async (t) => {
    const storage = new MemoryStorage();
    const tls = resolveTlsMaterial({ enabled: true, lanIp: '127.0.0.1', storage });
    assert.ok(tls);
    const tokens = new TokenStore(storage);
    const { token } = tokens.create('tls-reader', ['read']);
    tokens.dismissReveal();
    const logs: string[] = [];
    const server = new LocalApiServer({
        bindAddress: '127.0.0.1',
        port: 0,
        allowLoopback: false,
        tokens,
        events: new EventLog(storage),
        backend: stubBackend(),
        logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
        version: '0.2.0',
        tls: { cert: tls.cert, key: tls.key, fingerprintSha256: tls.fingerprintSha256 },
    });
    await server.start();
    t.after(() => server.stop());

    assert.equal(server.tlsEnabled, true);
    assert.equal(server.certFingerprint, tls.fingerprintSha256);

    const health = await httpsGet(server.port, '/api/v1/health');
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { ok: true });

    const status = await httpsGet(server.port, '/api/v1/status', { Authorization: `Bearer ${token}` });
    assert.equal(status.status, 200);
    assert.equal((JSON.parse(status.body) as { ok: boolean }).ok, true);

    const joinedLogs = logs.join('\n');
    assert.match(joinedLogs, /https:\/\/127\.0\.0\.1:/);
    assert.equal(joinedLogs.includes('PRIVATE KEY'), false);
    assert.equal(joinedLogs.includes(token), false);
});
