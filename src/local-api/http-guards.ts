/**
 * Request guards for the local API: Host allow-list, CORS, JSON Content-Type,
 * and a per-IP cap on failed authentications.
 */

import { isIP } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { apiError } from './errors';

/** Parse the Host header to a hostname (no port). */
export function parseHostHeader(host: string | undefined): string | undefined {
    if (!host) return undefined;
    const trimmed = host.trim().toLowerCase();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('[')) {
        const end = trimmed.indexOf(']');
        if (end < 0) return undefined;
        return trimmed.slice(1, end);
    }
    const colon = trimmed.lastIndexOf(':');
    if (colon > 0 && /^\d+$/.test(trimmed.slice(colon + 1))) return trimmed.slice(0, colon);
    return trimmed;
}

/**
 * Accept Host values that are an IP literal, localhost, or a configured name.
 * This blocks DNS rebinding to an arbitrary hostname.
 */
export function isAllowedHost(hostHeader: string | undefined, allowedNames: readonly string[] = []): boolean {
    const host = parseHostHeader(hostHeader);
    if (!host) return false;
    if (isIP(host) || host === 'localhost') return true;
    const allowed = allowedNames.map((n) => n.trim().toLowerCase()).filter(Boolean);
    return allowed.includes(host);
}

export function isJsonContentType(req: IncomingMessage): boolean {
    const raw = req.headers['content-type'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return false;
    return /^application\/json\s*(;|$)/i.test(value);
}

export function requireJsonContentType(req: IncomingMessage): void {
    if (!isJsonContentType(req)) {
        throw apiError(415, 'unsupported_media_type', 'Content-Type must be application/json');
    }
}

/** Echo the request Origin only when it is on the configured allow-list. Never sends *. */
export function allowedCorsOrigin(
    origin: string | string[] | undefined,
    allowList: readonly string[],
): string | undefined {
    if (!origin || Array.isArray(origin)) return undefined;
    if (allowList.includes(origin)) return origin;
    return undefined;
}

export function applyCors(res: ServerResponse, origin: string | undefined): void {
    if (!origin) return;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Vary', 'Origin');
}

/** 10 failed authentications per IP per minute, then 429. */
export class AuthFailureLimiter {
    private readonly windows = new Map<string, { count: number; resetAt: number; warned: boolean }>();

    constructor(
        private readonly limit = 10,
        private readonly windowMs = 60_000,
    ) {}

    isLimited(ip: string): boolean {
        this.prune();
        const entry = this.windows.get(ip);
        return Boolean(entry && Date.now() < entry.resetAt && entry.count >= this.limit);
    }

    /** Record a failure. Returns true if this failure should be logged at warn. */
    fail(ip: string): boolean {
        const now = Date.now();
        const existing = this.windows.get(ip);
        if (!existing || now >= existing.resetAt) {
            this.windows.set(ip, { count: 1, resetAt: now + this.windowMs, warned: false });
            return true;
        }
        existing.count += 1;
        if (existing.count > this.limit) {
            if (!existing.warned) {
                existing.warned = true;
                return true;
            }
            return false;
        }
        return true;
    }

    private prune(): void {
        const now = Date.now();
        if (this.windows.size < 64) return;
        for (const [ip, entry] of this.windows) {
            if (now >= entry.resetAt) this.windows.delete(ip);
        }
    }
}

export function csvList(raw: string | null | undefined): string[] {
    if (!raw?.trim()) return [];
    return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}
