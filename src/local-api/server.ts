/**
 * Local HTTP/JSON API, mounted at /api/v1.
 *
 * Off by default. When enabled, the listener binds 127.0.0.1 unless
 * "Expose API to local network" is on, in which case it binds the host
 * LAN IPv4 (same detection as SIP Contact) or 0.0.0.0 if none is found.
 * Unauthenticated loopback,
 * when enabled, is read-only. A later virtual ISAPI server can be mounted
 * beside this listener via additional handlers (phase 2).
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    createServer as createHttpServer,
    type IncomingMessage,
    type Server as HttpServer,
    type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { pickContactAddress } from '../sip/ua';
import { EventLog, type LocalEvent, type LocalEventType } from '../event-log';
import { apiError, ApiError, type ApiErrorBody } from './errors';
import { authenticate, remoteAddress, requireScope } from './auth';
import type { ApiActor, CallActionResult, LocalApiBackend, WebRtcAudioMode, WebRtcVideoStream } from './types';
import { hasScope, type TokenStore } from './tokens';
import { allowedCorsOrigin, applyCors, AuthFailureLimiter, isAllowedHost, requireJsonContentType } from './http-guards';

export const API_PREFIX = '/api/v1';
export const DEFAULT_API_PORT = 18789;
/** Bind used when the API is not exposed to the local network. */
export const LOCAL_API_LOOPBACK_BIND = '127.0.0.1';
/** Used only when expose is on and no LAN IPv4 can be detected. */
export const LOCAL_API_FALLBACK_BIND = '0.0.0.0';
export const MAX_SSE_CLIENTS = 16;
export const SSE_PING_MS = 25_000;

export type DetectLanAddress = (preferred?: string) => string | undefined;

/**
 * Resolves the listen address from the expose toggle.
 * Off (default) always binds 127.0.0.1.
 * On binds the SIP Contact / auto-detected LAN IPv4. If detection fails,
 * binds 0.0.0.0 so the API is still reachable on the LAN; token auth is
 * still required. Preferring a single LAN IP is the tighter choice;
 * 0.0.0.0 is only the fallback when no address can be found.
 */
export function resolveApiBindAddress(
    expose: boolean,
    preferred?: string,
    detect: DetectLanAddress = pickContactAddress,
): string {
    if (!expose) return LOCAL_API_LOOPBACK_BIND;
    return detect(preferred) ?? LOCAL_API_FALLBACK_BIND;
}

/** Concrete address already chosen by resolveApiBindAddress, or loopback if empty. */
export function concreteApiBind(raw: string | undefined): string {
    const trimmed = (raw ?? '').trim();
    return trimmed || LOCAL_API_LOOPBACK_BIND;
}

/**
 * Directory of the /test page, resolved from this module so the files are found
 * inside a Scrypted plugin bundle (not via process.cwd(), which can be planted).
 */
export function defaultLocalApiUiRoot(): string {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
        path.join(here, 'ui'),
        path.join(here, '../../fs/local-api-ui'),
        path.join(here, '../fs/local-api-ui'),
        path.join(here, 'fs/local-api-ui'),
        path.join(here, 'local-api-ui'),
        path.join(here, '../../../fs/local-api-ui'),
    ];
    for (const dir of candidates) {
        const resolved = path.resolve(dir);
        if (existsSync(path.join(resolved, 'index.html'))) return resolved;
    }
    return '';
}

/** Strict CSP for the token-free test page. Scripts and styles are same-origin files only. */
export const TEST_UI_CSP =
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; media-src 'self' blob: mediastream:; worker-src 'none'";

const TEST_UI_FILES: Record<string, { file: string; type: string }> = {
    '/test': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/test/': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/test/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
    '/test/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
};

export interface LocalApiLogger {
    info(message: string): void;
    warn(message: string): void;
}

/** Extra HTTP handler a later virtual ISAPI server can register on this listener. */
export interface HttpMount {
    canHandle(req: IncomingMessage, url: URL): boolean;
    handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> | void;
}

export interface LocalApiOptions {
    bindAddress: string;
    port: number;
    allowLoopback: boolean;
    tokens: TokenStore;
    events: EventLog;
    backend: LocalApiBackend;
    logger: LocalApiLogger;
    mounts?: HttpMount[];
    version: string;
    /** Directory containing index.html, app.js and app.css. */
    uiRoot?: string;
    /** Extra hostnames accepted in the Host header (IPs and localhost are always allowed). */
    allowedHosts?: string[];
    /** Exact Origin values that receive CORS headers. Empty by default; no wildcard. */
    corsOrigins?: string[];
    maxSseClients?: number;
    /** When provided, serves HTTPS instead of HTTP on the same port. */
    tls?: { cert: string; key: string; fingerprintSha256?: string };
}

interface SseClient {
    res: ServerResponse;
    tokenId?: string;
}

export class LocalApiServer {
    private server: HttpServer | HttpsServer | undefined;
    private readonly sse = new Set<SseClient>();
    private listenPort = 0;
    private effectiveBind = '';
    private readonly authLimiter = new AuthFailureLimiter();
    private unsubscribeTokens: (() => void) | undefined;
    private ssePing: NodeJS.Timeout | undefined;

    constructor(private readonly options: LocalApiOptions) {}

    get port(): number {
        return this.listenPort;
    }

    get bindAddress(): string {
        return this.effectiveBind || concreteApiBind(this.options.bindAddress);
    }

    get tlsEnabled(): boolean {
        return Boolean(this.options.tls);
    }

    get certFingerprint(): string | undefined {
        return this.options.tls?.fingerprintSha256;
    }

    /** Publishes an event to the log and to any SSE subscribers. */
    publish(event: LocalEvent): void {
        const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
        for (const client of this.sse) {
            try {
                client.res.write(frame);
            } catch {
                this.sse.delete(client);
            }
        }
    }

    async start(): Promise<void> {
        await this.stop();
        const bind = concreteApiBind(this.options.bindAddress);
        this.effectiveBind = bind;
        this.unsubscribeTokens = this.options.tokens.onChange((event) => {
            this.closeSseForToken(event.id);
            void Promise.resolve(this.options.backend.closeWebRtcSessionsForToken?.(event.id)).catch(() => undefined);
        });
        this.ssePing = setInterval(() => this.pingSse(), SSE_PING_MS);
        this.ssePing.unref();
        const listener = (req: IncomingMessage, res: ServerResponse) => {
            void this.dispatch(req, res);
        };
        const server = this.options.tls
            ? createHttpsServer({ cert: this.options.tls.cert, key: this.options.tls.key }, listener)
            : createHttpServer(listener);
        this.server = server;
        await new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => {
                server.off('error', onError);
                reject(err);
            };
            server.once('error', onError);
            server.listen(this.options.port, bind, () => {
                server.off('error', onError);
                const address = server.address();
                this.listenPort = typeof address === 'object' && address ? address.port : this.options.port;
                resolve();
            });
        });
        const scheme = this.options.tls ? 'https' : 'http';
        this.options.logger.info(`Local API listening on ${scheme}://${bind}:${this.listenPort} (/api/v1)`);
    }

    async stop(): Promise<void> {
        this.unsubscribeTokens?.();
        this.unsubscribeTokens = undefined;
        if (this.ssePing) {
            clearInterval(this.ssePing);
            this.ssePing = undefined;
        }
        for (const client of this.sse) {
            try {
                client.res.end();
            } catch {
                // already closed
            }
        }
        this.sse.clear();
        await Promise.resolve(this.options.backend.closeAllWebRtcSessions?.()).catch(() => undefined);
        const server = this.server;
        this.server = undefined;
        this.listenPort = 0;
        this.effectiveBind = '';
        if (!server) return;
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
        if (!isAllowedHost(hostHeader, this.options.allowedHosts ?? [])) {
            this.writeError(res, apiError(400, 'invalid_host', 'Invalid Host header'));
            return;
        }
        const host = hostHeader ?? 'localhost';
        let url: URL;
        try {
            const scheme = this.options.tls ? 'https' : 'http';
            url = new URL(req.url ?? '/', `${scheme}://${host}`);
        } catch {
            this.writeError(res, apiError(400, 'validation', 'Invalid request URL'));
            return;
        }
        this.setCors(req, res);
        if (req.method === 'OPTIONS' && url.pathname.startsWith(API_PREFIX)) {
            res.writeHead(204);
            res.end();
            return;
        }
        for (const mount of this.options.mounts ?? []) {
            if (mount.canHandle(req, url)) {
                try {
                    await mount.handle(req, res, url);
                } catch (e) {
                    this.writeError(res, asApiError(e));
                }
                return;
            }
        }
        if (this.serveTestUi(req, res, url)) return;
        if (!url.pathname.startsWith(API_PREFIX)) {
            this.writeError(res, apiError(404, 'not_found', 'Not found'));
            return;
        }
        try {
            await this.handleApi(req, res, url);
        } catch (e) {
            this.writeError(res, asApiError(e));
        }
    }

    /** Serves GET /test (and a /api/v1/ui redirect) without a token. */
    private serveTestUi(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
        const method = req.method ?? 'GET';
        if (method === 'GET' && (url.pathname === '/api/v1/ui' || url.pathname === '/api/v1/ui/')) {
            res.writeHead(302, {
                Location: '/test',
                'Content-Security-Policy': TEST_UI_CSP,
                'X-Frame-Options': 'DENY',
            });
            res.end();
            return true;
        }
        const asset = TEST_UI_FILES[url.pathname];
        if (!asset) return false;
        if (method !== 'GET' && method !== 'HEAD') {
            this.writeError(res, apiError(404, 'not_found', 'Not found'));
            return true;
        }
        const root = this.uiDirectory();
        const file = path.join(root, asset.file);
        if (!root || !existsSync(file) || !file.startsWith(root)) {
            this.writeError(res, apiError(404, 'not_found', 'Test UI is not installed'));
            return true;
        }
        const body = readFileSync(file);
        res.writeHead(200, {
            'Content-Type': asset.type,
            'Content-Length': body.length,
            'Content-Security-Policy': TEST_UI_CSP,
            'X-Frame-Options': 'DENY',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'Cache-Control': 'no-store',
        });
        if (method === 'HEAD') res.end();
        else res.end(body);
        return true;
    }

    private uiDirectory(): string {
        const candidates = [this.options.uiRoot, defaultLocalApiUiRoot()].filter((d): d is string => Boolean(d));
        for (const dir of candidates) {
            const resolved = path.resolve(dir);
            if (existsSync(path.join(resolved, 'index.html'))) return resolved;
        }
        return '';
    }

    private async handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
        const path = url.pathname.slice(API_PREFIX.length) || '/';
        const method = req.method ?? 'GET';
        if (method === 'POST' || method === 'PUT' || method === 'PATCH') requireJsonContentType(req);
        const anonymous = method === 'GET' && path === '/health';
        const ip = remoteAddress(req);
        let auth;
        try {
            auth = authenticate(req, this.options.tokens, this.options.allowLoopback, { allowAnonymous: anonymous });
        } catch (e) {
            if (e instanceof ApiError && e.status === 401) {
                const shouldLog = this.authLimiter.fail(ip);
                if (this.authLimiter.isLimited(ip)) {
                    if (shouldLog) this.options.logger.warn('Local API 429 rate_limited');
                    throw apiError(429, 'rate_limited', 'Too many failed authentication attempts');
                }
            }
            throw e;
        }

        if (method === 'GET' && path === '/health') {
            this.writeJson(res, 200, { ok: true });
            return;
        }
        if (method === 'GET' && path === '/status') {
            requireScope(auth, 'read');
            this.writeJson(res, 200, await this.options.backend.status());
            return;
        }
        if (method === 'GET' && path === '/stream') {
            requireScope(auth, 'read');
            this.writeJson(res, 200, this.options.backend.streamInfo());
            return;
        }
        if (method === 'GET' && path === '/snapshot') {
            requireScope(auth, 'read');
            const jpeg = await this.options.backend.snapshot();
            res.writeHead(200, {
                'Content-Type': 'image/jpeg',
                'Content-Length': jpeg.length,
                'Cache-Control': 'no-store',
            });
            res.end(jpeg);
            return;
        }
        if (method === 'GET' && path === '/events') {
            requireScope(auth, 'read');
            this.openSse(req, res, auth.token?.id);
            return;
        }
        if (method === 'GET' && path === '/events/recent') {
            requireScope(auth, 'read');
            const limit = parseLimit(url.searchParams.get('limit'));
            const since = url.searchParams.get('since') ?? undefined;
            const type = url.searchParams.get('type') ?? undefined;
            this.writeJson(res, 200, this.options.events.query({ limit, since, type }));
            return;
        }
        const picture = path.match(/^\/events\/([^/]+)\/picture$/);
        if (method === 'GET' && picture) {
            requireScope(auth, 'read');
            const id = decodePathParam(picture[1]);
            const bytes = this.options.events.picture(id);
            if (!bytes) throw apiError(404, 'not_found', 'No picture for this event', { id });
            res.writeHead(200, {
                'Content-Type': 'image/jpeg',
                'Content-Length': bytes.length,
                'Cache-Control': 'no-store',
            });
            res.end(Buffer.from(bytes));
            return;
        }
        if (method === 'POST' && path === '/calls/current/answer') {
            requireScope(auth, 'control');
            this.writeJson(res, 200, await this.callAction('answer', actorOf(auth, ip)));
            return;
        }
        if (method === 'POST' && path === '/calls/current/reject') {
            requireScope(auth, 'control');
            this.writeJson(res, 200, await this.callAction('reject', actorOf(auth, ip)));
            return;
        }
        if (method === 'POST' && path === '/calls/current/hangup') {
            requireScope(auth, 'control');
            this.writeJson(res, 200, await this.callAction('hangup', actorOf(auth, ip)));
            return;
        }
        const unlock = path.match(/^\/locks\/([^/]+)\/unlock$/);
        if (method === 'POST' && unlock) {
            requireScope(auth, 'unlock');
            const id = decodePathParam(unlock[1]);
            if (!id) throw apiError(400, 'validation', 'Lock id is required');
            const body = await readJson(req);
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                throw apiError(400, 'validation', 'JSON object body is required', { field: 'confirm' });
            }
            if ((body as { confirm?: unknown }).confirm !== true) {
                throw apiError(400, 'validation', 'confirm must be true', { field: 'confirm' });
            }
            const actor = actorOf(auth, ip);
            this.options.logger.info(`Local API unlock door ${id} by token "${actor.tokenName}" from ${actor.ip}`);
            this.publish(
                this.options.events.append({
                    type: 'unlock_request',
                    lockId: id,
                    message: `by token "${actor.tokenName}" from ${actor.ip}`,
                }),
            );
            await this.options.backend.unlock(id, true, actor);
            this.writeJson(res, 200, { ok: true, id });
            return;
        }
        if (method === 'POST' && path === '/webrtc/sessions') {
            requireScope(auth, 'read');
            const body = await readJson(req);
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                throw apiError(400, 'validation', 'JSON object body is required', { field: 'sdp' });
            }
            const raw = body as { sdp?: unknown; video?: unknown; audio?: unknown };
            if (typeof raw.sdp !== 'string' || !raw.sdp.trim()) {
                throw apiError(400, 'validation', 'sdp is required', { field: 'sdp' });
            }
            const video: WebRtcVideoStream = raw.video === undefined ? 'sub' : (raw.video as WebRtcVideoStream);
            if (video !== 'sub' && video !== 'main') {
                throw apiError(400, 'validation', 'video must be "sub" or "main"', { field: 'video' });
            }
            const audio: WebRtcAudioMode = raw.audio === undefined ? 'recvonly' : (raw.audio as WebRtcAudioMode);
            if (audio !== 'recvonly' && audio !== 'sendrecv') {
                throw apiError(400, 'validation', 'audio must be "recvonly" or "sendrecv"', { field: 'audio' });
            }
            if (audio === 'sendrecv') {
                requireScope(auth, 'talk');
            }
            if (!this.options.backend.createWebRtcSession) {
                throw apiError(503, 'media_unavailable', 'WebRTC media relay is not available');
            }
            const created = await this.options.backend.createWebRtcSession(
                { sdp: raw.sdp, video, audio },
                { tokenId: auth.token?.id, actor: actorOf(auth, ip) },
            );
            this.writeJson(res, 201, created);
            return;
        }
        const webrtcSession = path.match(/^\/webrtc\/sessions\/([^/]+)$/);
        if (method === 'DELETE' && webrtcSession) {
            requireScope(auth, 'read');
            const id = decodePathParam(webrtcSession[1]);
            if (!id) throw apiError(400, 'validation', 'Session id is required');
            if (!this.options.backend.deleteWebRtcSession) {
                throw apiError(404, 'not_found', 'WebRTC session not found');
            }
            const isAdmin = Boolean(auth.token && hasScope(auth.token.scopes, 'admin'));
            await this.options.backend.deleteWebRtcSession(id, { tokenId: auth.token?.id, isAdmin });
            this.writeJson(res, 200, { ok: true, id });
            return;
        }
        throw apiError(404, 'not_found', 'Not found');
    }

    private async callAction(action: 'answer' | 'reject' | 'hangup', actor: ApiActor): Promise<CallActionResult> {
        try {
            const result = await this.options.backend[action]();
            const type: LocalEventType = action === 'answer' ? 'answered' : action === 'reject' ? 'cancel' : 'hangup';
            this.publish(
                this.options.events.append({
                    type,
                    message: `by token "${actor.tokenName}" from ${actor.ip}`,
                }),
            );
            return result;
        } catch (e) {
            if (e instanceof ApiError) throw e;
            const message = e instanceof Error ? e.message : String(e);
            if (/no call/i.test(message)) throw apiError(409, 'no_call', 'No call is in progress');
            throw e;
        }
    }

    private openSse(req: IncomingMessage, res: ServerResponse, tokenId?: string): void {
        const cap = this.options.maxSseClients ?? MAX_SSE_CLIENTS;
        if (this.sse.size >= cap) throw apiError(429, 'too_many_clients', 'Too many event streams');
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.write(': connected\n\n');
        const client: SseClient = { res, tokenId };
        this.sse.add(client);
        req.on('close', () => this.sse.delete(client));
    }

    private closeSseForToken(tokenId: string): void {
        for (const client of [...this.sse]) {
            if (client.tokenId !== tokenId) continue;
            this.sse.delete(client);
            try {
                client.res.end();
            } catch {
                // already closed
            }
        }
    }

    private pingSse(): void {
        for (const client of [...this.sse]) {
            try {
                client.res.write(': ping\n\n');
            } catch {
                this.sse.delete(client);
            }
        }
    }

    private setCors(req: IncomingMessage, res: ServerResponse): void {
        const origin = allowedCorsOrigin(req.headers.origin, this.options.corsOrigins ?? []);
        applyCors(res, origin);
    }

    private writeJson(res: ServerResponse, status: number, body: unknown): void {
        const json = JSON.stringify(body);
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(json),
        });
        res.end(json);
    }

    private writeError(res: ServerResponse, error: ApiError): void {
        const body: ApiErrorBody = error.toJSON();
        if (error.status === 500 && error.details && typeof error.details === 'object' && 'detail' in error.details) {
            this.options.logger.warn(
                `Local API 500 internal: ${String((error.details as { detail: unknown }).detail)}`,
            );
        } else {
            this.options.logger.warn(`Local API ${error.status} ${error.code}`);
        }
        this.writeJson(res, error.status, body);
    }
}

function asApiError(error: unknown): ApiError {
    if (error instanceof ApiError) return error;
    const detail = error instanceof Error ? error.message : String(error);
    // Log the detail at the server; clients only see a generic message.
    return apiError(500, 'internal', 'Internal error', { detail });
}

function actorOf(auth: { token?: { name: string } }, ip: string): ApiActor {
    return { tokenName: auth.token?.name ?? 'loopback', ip };
}

function decodePathParam(raw: string): string {
    try {
        return decodeURIComponent(raw);
    } catch {
        throw apiError(400, 'validation', 'Invalid path parameter');
    }
}

function parseLimit(raw: string | null): number | undefined {
    if (raw === null || raw === '') return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1)
        throw apiError(400, 'validation', 'limit must be a positive integer', { field: 'limit' });
    return value;
}

const MAX_BODY = 64 * 1024;

export async function readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) throw apiError(400, 'validation', 'Request body is too large');
        chunks.push(chunk as Buffer);
    }
    if (chunks.length === 0) return {};
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    try {
        return JSON.parse(raw);
    } catch {
        throw apiError(400, 'validation', 'Request body must be JSON');
    }
}
