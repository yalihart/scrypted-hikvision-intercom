import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventLog } from '../../src/event-log';
import { apiError } from '../../src/local-api/errors';
import { defaultLocalApiUiRoot, LocalApiServer, resolveApiBindAddress, TEST_UI_CSP } from '../../src/local-api/server';
import { TokenStore } from '../../src/local-api/tokens';
import type { CallActionResult, LocalApiBackend, StatusResponse } from '../../src/local-api/types';
import { MemoryStorage } from '../helpers/scrypted';

function backend(state: { call: 'idle' | 'ring' | 'onCall' } = { call: 'ring' }): LocalApiBackend {
    return {
        status: (): StatusResponse => ({
            ok: true,
            registration: { state: 'registered', number: '10010110001' },
            call: { state: state.call },
            locks: [{ id: '1', name: 'Door 1', state: 'Locked' }],
            api: { bindAddress: '127.0.0.1', port: 0 },
        }),
        answer: async (): Promise<CallActionResult> => {
            if (state.call === 'idle') throw apiError(409, 'no_call', 'No call is in progress');
            const idempotent = state.call === 'onCall';
            state.call = 'onCall';
            return { ok: true, state: 'onCall', idempotent: idempotent || undefined };
        },
        reject: async (): Promise<CallActionResult> => {
            if (state.call === 'idle') throw apiError(409, 'no_call', 'No call is in progress');
            state.call = 'idle';
            return { ok: true, state: 'idle' };
        },
        hangup: async (): Promise<CallActionResult> => {
            if (state.call === 'idle') throw apiError(409, 'no_call', 'No call is in progress');
            state.call = 'idle';
            return { ok: true, state: 'idle' };
        },
        unlock: async (_id, confirm) => {
            if (!confirm) throw new Error('confirm');
        },
        snapshot: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        streamInfo: () => ({
            rtsp: {
                main: 'rtsp://192.168.1.20:554/ISAPI/Streaming/channels/101',
                sub: 'rtsp://192.168.1.20:554/ISAPI/Streaming/channels/102',
            },
        }),
    };
}

async function start(options: {
    allowLoopback?: boolean;
    state?: { call: 'idle' | 'ring' | 'onCall' };
    logs?: string[];
}) {
    const storage = new MemoryStorage();
    const tokens = new TokenStore(storage);
    const events = new EventLog(storage);
    const logs = options.logs ?? [];
    const server = new LocalApiServer({
        bindAddress: '127.0.0.1',
        port: 0,
        allowLoopback: options.allowLoopback ?? false,
        tokens,
        events,
        backend: backend(options.state ?? { call: 'ring' }),
        logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
        version: '0.2.0',
        uiRoot: new URL('../../src/local-api/ui', import.meta.url).pathname,
    });
    await server.start();
    const origin = `http://127.0.0.1:${server.port}`;
    const base = `${origin}/api/v1`;
    return { server, tokens, events, logs, base, origin };
}

test('routing, auth, scopes, validation, idempotency and SSE', async (t) => {
    const logs: string[] = [];
    const { server, tokens, events, logs: l, base } = await start({ logs, state: { call: 'ring' } });
    t.after(() => server.stop());

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const unauth = await fetch(`${base}/status`);
    assert.equal(unauth.status, 401);
    const body = (await unauth.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'unauthorized');

    const reader = tokens.create('reader', ['read']);
    const controller = tokens.create('controller', ['control']);
    const locker = tokens.create('locker', ['unlock']);
    tokens.dismissReveal();
    assert.equal(l.join('\n').includes(reader.token), false);
    assert.equal(l.join('\n').includes(controller.token), false);

    const headers = (token: string) => ({ Authorization: `Bearer ${token}` });

    const forbidden = await fetch(`${base}/status`, { headers: headers(controller.token) });
    assert.equal(forbidden.status, 403);
    assert.equal(((await forbidden.json()) as { error: { code: string } }).error.code, 'forbidden');

    const status = await fetch(`${base}/status`, { headers: headers(reader.token) });
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as { call: { state: string }; registration: { state: string } };
    assert.equal(statusBody.call.state, 'ring');
    assert.equal(statusBody.registration.state, 'registered');

    const noControl = await fetch(`${base}/calls/current/answer`, {
        method: 'POST',
        headers: { ...headers(reader.token), 'Content-Type': 'application/json' },
    });
    assert.equal(noControl.status, 403);

    const answered = await fetch(`${base}/calls/current/answer`, {
        method: 'POST',
        headers: { ...headers(controller.token), 'Content-Type': 'application/json' },
    });
    assert.equal(answered.status, 200);
    assert.equal(((await answered.json()) as CallActionResult).state, 'onCall');

    const again = await fetch(`${base}/calls/current/answer`, {
        method: 'POST',
        headers: { ...headers(controller.token), 'Content-Type': 'application/json' },
    });
    assert.equal(again.status, 200);
    const againBody = (await again.json()) as CallActionResult;
    assert.equal(againBody.idempotent, true);

    const noConfirm = await fetch(`${base}/locks/1/unlock`, {
        method: 'POST',
        headers: { ...headers(locker.token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: false }),
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(((await noConfirm.json()) as { error: { code: string } }).error.code, 'validation');

    const unlocked = await fetch(`${base}/locks/1/unlock`, {
        method: 'POST',
        headers: { ...headers(locker.token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
    });
    assert.equal(unlocked.status, 200);

    const jpeg = Buffer.from([0xff, 0xd8, 0x00, 0x01]);
    const event = events.append({
        type: 'unlock',
        source: 'face',
        lockId: '1',
        lockName: 'Door 1',
        person: '2',
        pictureBytes: jpeg,
    });
    assert.equal(event.picture, `/api/v1/events/${event.id}/picture`);
    const recent = await fetch(`${base}/events/recent?type=unlock&limit=10`, { headers: headers(reader.token) });
    const page = (await recent.json()) as { events: Array<{ id: string; source: string }>; total: number };
    assert.equal(page.events[0]?.id, event.id);
    assert.equal(page.events[0]?.source, 'face');

    const pic = await fetch(`${base}/events/${event.id}/picture`, { headers: headers(reader.token) });
    assert.equal(pic.status, 200);
    assert.equal(pic.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await pic.arrayBuffer()), jpeg);

    tokens.revoke(reader.record.id);
    const revoked = await fetch(`${base}/status`, { headers: headers(reader.token) });
    assert.equal(revoked.status, 401);

    const sseToken = tokens.create('sse', ['read']);
    tokens.dismissReveal();
    const abort = new AbortController();
    const sse = await fetch(`${base}/events`, { headers: headers(sseToken.token), signal: abort.signal });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get('content-type') ?? '', /text\/event-stream/);
    const readerStream = sse.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const collected = new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('SSE timeout')), 2000);
        const pump = (): void => {
            readerStream.read().then(({ done, value }) => {
                if (done) return;
                buffer += decoder.decode(value, { stream: true });
                if (buffer.includes('event: motion')) {
                    clearTimeout(timeout);
                    resolve(buffer);
                } else pump();
            }, reject);
        };
        pump();
    });
    await new Promise((r) => setTimeout(r, 20));
    const motion = events.append({ type: 'motion' });
    server.publish(motion);
    const frame = await collected;
    abort.abort();
    assert.match(frame, /event: motion/);
    assert.match(frame, new RegExp(motion.id));

    assert.equal(l.join('\n').includes(sseToken.token), false);
});

test('unauthenticated loopback is denied by default and allowed when enabled', async (t) => {
    const denied = await start({ allowLoopback: false });
    t.after(() => denied.server.stop());
    assert.equal((await fetch(`${denied.base}/status`)).status, 401);

    const allowed = await start({ allowLoopback: true });
    t.after(() => allowed.server.stop());
    const res = await fetch(`${allowed.base}/status`);
    assert.equal(res.status, 200);
});

test('hangup without a call returns a structured no_call error', async (t) => {
    const { server, tokens, base } = await start({ state: { call: 'idle' } });
    t.after(() => server.stop());
    const { token } = tokens.create('c', ['control']);
    tokens.dismissReveal();
    const res = await fetch(`${base}/calls/current/hangup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'no_call');
});

test('GET /test serves the test UI without a token and sends a strict CSP', async (t) => {
    const { server, origin, base } = await start({});
    t.after(() => server.stop());

    const page = await fetch(`${origin}/test`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    const csp = page.headers.get('content-security-policy') ?? '';
    assert.equal(csp, TEST_UI_CSP);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'/);
    assert.equal(/unsafe-inline/.test(csp), false);
    assert.equal(/unsafe-eval/.test(csp), false);
    const html = await page.text();
    assert.match(html, /<script src="\/test\/app\.js"/);
    assert.equal(html.includes('cdn.'), false);

    const js = await fetch(`${origin}/test/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    assert.equal(js.headers.get('content-security-policy'), TEST_UI_CSP);
    const jsText = await js.text();
    assert.equal(jsText.includes('innerHTML'), false);
    assert.match(jsText, /sessionStorage/);
    assert.match(jsText, /own origin/);

    const css = await fetch(`${origin}/test/app.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') ?? '', /text\/css/);

    const redirect = await fetch(`${origin}/api/v1/ui`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/test');
    assert.equal(redirect.headers.get('x-frame-options'), 'DENY');

    assert.equal((await fetch(`${base}/status`)).status, 401);
});

test('a /test-page hangup POST with JSON Content-Type and body {} is not 415', async (t) => {
    const { server, tokens, base } = await start({ state: { call: 'onCall' } });
    t.after(() => server.stop());
    const created = tokens.create('page', ['control']);
    const res = await fetch(`${base}/calls/current/hangup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.token}`, 'Content-Type': 'application/json' },
        body: '{}',
    });
    assert.notEqual(res.status, 415);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; state: string };
    assert.equal(json.ok, true);
    assert.equal(json.state, 'idle');
});

test('GET /test is found from the plugin bundle, not process.cwd()', async (t) => {
    const prev = process.cwd();
    process.chdir('/tmp');
    const { EventLog } = await import('../../src/event-log');
    const { TokenStore } = await import('../../src/local-api/tokens');
    const { MemoryStorage } = await import('../helpers/scrypted');
    const mem = new MemoryStorage();
    const tokens = new TokenStore(mem);
    const events = new EventLog(mem);
    const server = new LocalApiServer({
        bindAddress: '127.0.0.1',
        port: 0,
        allowLoopback: false,
        tokens,
        events,
        backend: {
            status: async () => ({
                ok: true,
                registration: { state: 'idle' },
                call: { state: 'idle' },
                locks: [],
                api: { bindAddress: '127.0.0.1', port: 0 },
            }),
            answer: async () => ({ ok: true, state: 'idle' }),
            reject: async () => ({ ok: true, state: 'idle' }),
            hangup: async () => ({ ok: true, state: 'idle' }),
            unlock: async () => undefined,
            snapshot: async () => Buffer.alloc(0),
            streamInfo: () => ({ rtsp: { main: '', sub: '' } }),
        },
        logger: { info: () => undefined, warn: () => undefined },
        version: '0.2.0',
    });
    t.after(async () => {
        process.chdir(prev);
        await server.stop();
    });
    await server.start();
    const page = await fetch(`http://127.0.0.1:${server.port}/test`);
    assert.equal(page.status, 200);
    assert.ok(defaultLocalApiUiRoot().length > 0);
    assert.equal(
        defaultLocalApiUiRoot().includes('local-api-ui') ||
            defaultLocalApiUiRoot().endsWith('/ui') ||
            defaultLocalApiUiRoot().endsWith('/ui/'),
        true,
    );
});

test('resolveApiBindAddress maps the expose toggle to loopback or a LAN address', () => {
    assert.equal(resolveApiBindAddress(false), '127.0.0.1');
    assert.equal(resolveApiBindAddress(false, '192.168.1.50'), '127.0.0.1');
    assert.equal(resolveApiBindAddress(true, '192.168.1.50'), '192.168.1.50');
    assert.equal(
        resolveApiBindAddress(true, undefined, () => '192.168.1.10'),
        '192.168.1.10',
    );
    assert.equal(
        resolveApiBindAddress(true, undefined, () => undefined),
        '0.0.0.0',
    );
});
