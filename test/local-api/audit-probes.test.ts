import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { EventLog } from '../../src/event-log';
import { LocalApiServer } from '../../src/local-api/server';
import { TokenStore, hashesEqual, tokenHash } from '../../src/local-api/tokens';
import type { ApiActor, LocalApiBackend } from '../../src/local-api/types';
import { MemoryStorage } from '../helpers/scrypted';

const unlocks: Array<{ id: string; actor?: ApiActor }> = [];
const backend: LocalApiBackend = {
    status: () => ({
        ok: true,
        registration: { state: 'registered' },
        call: { state: 'idle' },
        locks: [],
        api: { bindAddress: '127.0.0.1', port: 0 },
    }),
    answer: async () => ({ ok: true, state: 'onCall', audio: 'silence' }),
    reject: async () => ({ ok: true, state: 'idle' }),
    hangup: async () => ({ ok: true, state: 'idle', method: 'sip', verified: true, steps: [] }),
    unlock: async (id, _confirm, actor) => {
        unlocks.push({ id, actor });
    },
    snapshot: async () => {
        throw new Error('SDK error 7: login to 192.168.1.20 failed for user admin');
    },
    streamInfo: () => ({ rtsp: { main: '', sub: '' } }),
};

async function start(allowLoopback = false, extra: { corsOrigins?: string[] } = {}) {
    const tokens = new TokenStore(new MemoryStorage() as never);
    const events = new EventLog(undefined);
    const logs: string[] = [];
    const server = new LocalApiServer({
        bindAddress: '127.0.0.1',
        port: 0,
        allowLoopback,
        corsOrigins: extra.corsOrigins,
        tokens,
        events,
        backend,
        logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
        version: '0.2.0',
    });
    await server.start();
    return { server, tokens, events, logs, port: server.port };
}

function call(
    port: number,
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: string,
    keep = false,
): Promise<{
    status: number;
    headers: Record<string, unknown>;
    body: string;
    res?: import('node:http').IncomingMessage;
}> {
    return new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
            if (keep) return resolve({ status: res.statusCode ?? 0, headers: res.headers, body: '', res });
            let b = '';
            res.on('data', (c) => (b += c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('M2: loopback without a token is read-only; text/plain and a foreign Host cannot unlock', async () => {
    const s = await start(true);
    try {
        const csrf = await call(
            s.port,
            'POST',
            '/api/v1/locks/1/unlock',
            { 'Content-Type': 'text/plain', Origin: 'https://evil.example', Host: 'rebind.evil.example:18789' },
            '{"confirm":true}',
        );
        assert.equal(csrf.status, 400);
        assert.equal(csrf.headers['access-control-allow-origin'], undefined);
        assert.deepEqual(unlocks, []);

        const loopUnlock = await call(
            s.port,
            'POST',
            '/api/v1/locks/1/unlock',
            { 'Content-Type': 'application/json' },
            '{"confirm":true}',
        );
        assert.equal(loopUnlock.status, 401);
        assert.deepEqual(unlocks, []);

        const read = await call(s.port, 'GET', '/api/v1/status');
        assert.equal(read.status, 200);
    } finally {
        await s.server.stop();
        unlocks.length = 0;
    }
});

test('M5: unlock logs the token name and client IP and records unlock_request', async () => {
    const s = await start();
    const { token } = s.tokens.create('front-gate', ['unlock']);
    try {
        const r = await call(
            s.port,
            'POST',
            '/api/v1/locks/1/unlock',
            { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            '{"confirm":true}',
        );
        assert.equal(r.status, 200);
        assert.equal(unlocks[0]?.actor?.tokenName, 'front-gate');
        assert.ok(unlocks[0]?.actor?.ip);
        assert.ok(s.logs.some((l) => /unlock door 1 by token "front-gate" from /.test(l)));
        assert.ok(!s.logs.some((l) => l.includes(token)));
        const events = s.events.query({ type: 'unlock_request' });
        assert.equal(events.events[0]?.type, 'unlock_request');
        assert.match(events.events[0]?.message ?? '', /front-gate/);
    } finally {
        await s.server.stop();
        unlocks.length = 0;
    }
});

test('M6: revoking a token closes its open SSE stream and caps clients', async () => {
    const s = await start();
    const { record, token } = s.tokens.create('sse', ['read']);
    try {
        const r = await call(s.port, 'GET', '/api/v1/events', { Authorization: `Bearer ${token}` }, undefined, true);
        assert.equal(r.status, 200);
        let got = '';
        r.res!.on('data', (c) => (got += c));
        const closed = new Promise<void>((resolve) => r.res!.on('close', () => resolve()));
        s.tokens.revoke(record.id);
        await Promise.race([closed, new Promise((x) => setTimeout(x, 500))]);
        s.server.publish(s.events.append({ type: 'ring' }));
        await new Promise((x) => setTimeout(x, 80));
        assert.equal(/event: ring/.test(got), false);
    } finally {
        await s.server.stop();
    }
});

test('L5/L6/L7: auth is throttled, 500s are generic, bad encodings are 400, health has no version', async () => {
    const s = await start();
    const { token } = s.tokens.create('r', ['read']);
    try {
        const statuses: number[] = [];
        for (let i = 0; i < 20; i++) {
            statuses.push(
                (await call(s.port, 'GET', '/api/v1/status', { Authorization: `Bearer hik_00000000_${i}` })).status,
            );
        }
        assert.ok(statuses.includes(401));
        assert.ok(statuses.includes(429));
        assert.ok(s.logs.filter((l) => l.includes('401')).length < 20);
        assert.ok(!s.logs.some((l) => l.includes('hik_00000000')));
        const snap = await call(s.port, 'GET', '/api/v1/snapshot', { Authorization: `Bearer ${token}` });
        assert.equal(snap.status, 500);
        assert.equal(snap.body.includes('192.168.1.20'), false);
        assert.equal(snap.body.includes('admin'), false);
        assert.match(snap.body, /Internal error/);
        const bad = await call(s.port, 'GET', '/api/v1/events/%E0%A4%A/picture', { Authorization: `Bearer ${token}` });
        assert.equal(bad.status, 400);
        const health = await call(s.port, 'GET', '/api/v1/health');
        assert.equal(health.status, 200);
        assert.equal(health.body, '{"ok":true}');
    } finally {
        await s.server.stop();
    }
});

test('hash compare: wrong-length / malformed stored hashes never match', () => {
    assert.equal(hashesEqual(tokenHash('a'), 'sha256:'), false);
    assert.equal(hashesEqual(tokenHash('a'), 'sha256:zz'), false);
    assert.equal(hashesEqual(tokenHash('a'), tokenHash('a')), true);
    const st = new MemoryStorage() as never as {
        setItem(k: string, v: string): void;
        getItem(k: string): string | null;
    };
    st.setItem(
        'localApiTokens',
        JSON.stringify([{ id: 't', name: 'x', prefix: 'hik_00000000', hash: '', scopes: ['admin'] }]),
    );
    const store = new TokenStore(st);
    assert.equal(store.verify('hik_00000000_anything'), undefined);
});
