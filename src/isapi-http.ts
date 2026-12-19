/**
 * ISAPI over a direct HTTP connection to the doorbell (Digest only by default).
 * Used when the transport setting is HTTP, or as a fallback from the SDK tunnel.
 * Basic auth over cleartext HTTP is off unless explicitly enabled. The password
 * is never logged.
 */

import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { createHash } from 'node:crypto';
import { fail, hostError, ok, type Result } from './sdk/errors';
import type { IsapiRequest, IsapiResponse } from './sdk/protocol';
import type { IsapiTransport } from './isapi-tunnel';
import { parseIsapiStatus } from './isapi-tunnel';

export interface HttpIsapiOptions {
    host: string;
    port: number;
    username: string;
    password: string;
    /** Default timeout when the request does not set one. */
    timeoutMs?: number;
    /** When true, a Basic WWW-Authenticate challenge may be answered. Off by default. */
    allowBasic?: boolean;
}

function parseWwwAuthenticate(
    header: string | undefined,
): { scheme: string; params: Record<string, string> } | undefined {
    if (!header) return undefined;
    const match = header.match(/^(Digest|Basic)\s+(.*)$/i);
    if (!match) return undefined;
    const params: Record<string, string> = {};
    for (const part of match[2].split(',')) {
        const kv = part.trim().match(/^(\w+)=(?:"([^"]*)"|([^,\s]*))$/);
        if (kv) params[kv[1].toLowerCase()] = kv[2] ?? kv[3] ?? '';
    }
    return { scheme: match[1], params };
}

function ha1(username: string, realm: string, password: string): string {
    return createHash('md5').update(`${username}:${realm}:${password}`).digest('hex');
}

function digestAuthorization(
    options: HttpIsapiOptions,
    method: string,
    path: string,
    params: Record<string, string>,
    nc: number,
    cnonce: string,
): string {
    const realm = params.realm ?? '';
    const nonce = params.nonce ?? '';
    const qop = (params.qop ?? '').split(',')[0]?.trim();
    const uri = path;
    const h1 = ha1(options.username, realm, options.password);
    const h2 = createHash('md5').update(`${method}:${uri}`).digest('hex');
    const response = qop
        ? createHash('md5')
              .update(`${h1}:${nonce}:${nc.toString(16).padStart(8, '0')}:${cnonce}:${qop}:${h2}`)
              .digest('hex')
        : createHash('md5').update(`${h1}:${nonce}:${h2}`).digest('hex');
    const parts = [
        `username="${options.username}"`,
        `realm="${realm}"`,
        `nonce="${nonce}"`,
        `uri="${uri}"`,
        `response="${response}"`,
        `algorithm="${params.algorithm || 'MD5'}"`,
    ];
    if (params.opaque) parts.push(`opaque="${params.opaque}"`);
    if (qop) {
        parts.push(`qop=${qop}`, `nc=${nc.toString(16).padStart(8, '0')}`, `cnonce="${cnonce}"`);
    }
    return `Digest ${parts.join(', ')}`;
}

const MAX_ISAPI_BODY = 1_000_000;

function collect(
    response: IncomingMessage,
    timeoutMs: number,
    maxBytes = MAX_ISAPI_BODY,
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            response.destroy(new Error('timeout'));
        }, timeoutMs);
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                clearTimeout(timer);
                response.destroy();
                reject(new Error('ISAPI response too large'));
                return;
            }
            chunks.push(chunk);
        });
        response.on('end', () => {
            clearTimeout(timer);
            resolve({
                status: response.statusCode ?? 0,
                headers: response.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            });
        });
        response.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

/** Builds an IsapiResponse from an HTTP body (status document parsed when present). */
export function httpBodyToIsapi(body: string): IsapiResponse {
    const status = parseIsapiStatus(body);
    const statusLine = status.statusString ?? status.subStatusCode ?? '';
    return { body, status: statusLine };
}

export class HttpIsapiTransport implements IsapiTransport {
    private nc = 0;

    constructor(private readonly options: HttpIsapiOptions) {}

    async request(request: IsapiRequest): Promise<Result<IsapiResponse>> {
        const timeoutMs = request.timeoutMs ?? this.options.timeoutMs ?? 5000;
        try {
            const first = await this.send(request, timeoutMs);
            if (first.status !== 401) return ok(httpBodyToIsapi(first.body));
            const challenge = parseWwwAuthenticate(
                Array.isArray(first.headers['www-authenticate'])
                    ? first.headers['www-authenticate'][0]
                    : first.headers['www-authenticate'],
            );
            if (!challenge) return ok(httpBodyToIsapi(first.body));
            let authorization: string;
            if (challenge.scheme.toLowerCase() === 'digest') {
                this.nc += 1;
                const cnonce = createHash('md5')
                    .update(String(Date.now()) + String(this.nc))
                    .digest('hex')
                    .slice(0, 16);
                authorization = digestAuthorization(
                    this.options,
                    request.method,
                    request.path,
                    challenge.params,
                    this.nc,
                    cnonce,
                );
            } else if (challenge.scheme.toLowerCase() === 'basic' && this.options.allowBasic) {
                const token = Buffer.from(`${this.options.username}:${this.options.password}`).toString('base64');
                authorization = `Basic ${token}`;
            } else {
                return fail(
                    hostError(
                        'ISAPI HTTP',
                        challenge.scheme.toLowerCase() === 'basic'
                            ? 'refusing Basic authentication over HTTP'
                            : 'unsupported authentication scheme',
                    ),
                );
            }
            const second = await this.send(request, timeoutMs, authorization);
            if (second.status === 401) {
                return fail(hostError('ISAPI HTTP', 'authentication failed'));
            }
            return ok(httpBodyToIsapi(second.body));
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            return fail(hostError('ISAPI HTTP', message === 'timeout' ? 'timed out' : message));
        }
    }

    private send(
        request: IsapiRequest,
        timeoutMs: number,
        authorization?: string,
    ): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
        const path = request.path.startsWith('/') ? request.path : `/${request.path}`;
        const headers: Record<string, string | number> = {
            Host: `${this.options.host}:${this.options.port}`,
            Connection: 'close',
        };
        if (authorization) headers.Authorization = authorization;
        if (request.body) {
            headers['Content-Type'] = request.contentType ?? 'application/xml; charset="UTF-8"';
            headers['Content-Length'] = Buffer.byteLength(request.body);
        }
        const opts: RequestOptions = {
            host: this.options.host,
            port: this.options.port,
            method: request.method,
            path,
            headers,
        };
        return new Promise((resolve, reject) => {
            const req = httpRequest(opts, (res) => {
                collect(res, timeoutMs).then(resolve, reject);
            });
            req.setTimeout(timeoutMs, () => {
                req.destroy(new Error('timeout'));
            });
            req.on('error', reject);
            if (request.body) req.write(request.body);
            req.end();
        });
    }
}
