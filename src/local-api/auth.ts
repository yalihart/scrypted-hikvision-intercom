/**
 * Bearer-token auth for the local API.
 *
 * A token is required unless the request is from a loopback address and the
 * "Allow unauthenticated loopback" setting is on (it is off by default).
 * Unauthenticated loopback is read-only: never unlock or control.
 * Tokens are never written to logs.
 */

import type { IncomingMessage } from 'node:http';
import { apiError } from './errors';
import { hasScope, parseBearer, type ApiScope, type TokenStore, type VerifiedToken } from './tokens';

export function remoteAddress(req: IncomingMessage): string {
    const raw = req.socket.remoteAddress ?? '';
    return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

export function isLoopbackAddress(address: string): boolean {
    return address === '127.0.0.1' || address === '::1' || address === 'localhost';
}

export interface AuthResult {
    token?: VerifiedToken;
    loopback: boolean;
}

/**
 * Authenticates a request. `allowLoopback` skips the token only for loopback
 * clients when true. `/health` is allowed through unauthenticated.
 */
export function authenticate(
    req: IncomingMessage,
    store: TokenStore,
    allowLoopback: boolean,
    options: { allowAnonymous?: boolean } = {},
): AuthResult {
    const loopback = isLoopbackAddress(remoteAddress(req));
    const presented = parseBearer(header(req, 'authorization'));
    if (presented) {
        const token = store.verify(presented);
        if (!token) throw apiError(401, 'unauthorized', 'Invalid bearer token');
        return { token, loopback };
    }
    if (options.allowAnonymous) return { loopback };
    if (allowLoopback && loopback) return { loopback };
    throw apiError(401, 'unauthorized', 'Bearer token required');
}

/** Throws 403 if the authenticated principal lacks the scope. */
export function requireScope(auth: AuthResult, scope: ApiScope): void {
    if (!auth.token) {
        // Unauthenticated loopback may only read. /health uses allowAnonymous.
        if (auth.loopback && scope === 'read') return;
        throw apiError(401, 'unauthorized', 'Bearer token required');
    }
    if (!hasScope(auth.token.scopes, scope)) {
        throw apiError(403, 'forbidden', `This token is missing the "${scope}" scope`, { scope });
    }
}

function header(req: IncomingMessage, name: string): string | undefined {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
}
