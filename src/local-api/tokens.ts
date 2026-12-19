/**
 * Named API tokens for the local HTTP API.
 *
 * The plaintext token is returned only from create() and rotate(), and held
 * briefly in memory so the settings UI can show it once. Plugin storage keeps
 * the sha256 hash and an identifying prefix, never the token itself.
 * Verification uses crypto.timingSafeEqual. Tokens are never logged.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const API_SCOPES = ['read', 'control', 'talk', 'unlock', 'admin'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export const TOKEN_STORAGE_KEY = 'localApiTokens';
export const TOKEN_NAME_KEY = 'localApi.tokenName';
export const TOKEN_SCOPES_KEY = 'localApi.tokenScopes';
export const TOKEN_CREATE_KEY = 'localApi.createToken';
export const TOKEN_REVEAL_KEY = 'localApi.revealedToken';
export const TOKEN_DISMISS_KEY = 'localApi.dismissToken';

export function tokenRevokeKey(id: string): string {
    return `localApi.revoke.${id}`;
}

export function tokenRotateKey(id: string): string {
    return `localApi.rotate.${id}`;
}

/** Record stored in plugin storage. No plaintext token. */
export interface StoredApiToken {
    id: string;
    name: string;
    /** Leading `hik_` + 8 hex characters, shown in the UI and used to find the record. */
    prefix: string;
    /** Hex sha256 of the full token, prefixed with "sha256:". */
    hash: string;
    scopes: ApiScope[];
    createdAt: string;
    lastUsedAt?: string;
}

export interface TokenReveal {
    id: string;
    name: string;
    token: string;
}

export interface VerifiedToken {
    id: string;
    name: string;
    scopes: ApiScope[];
}

export interface TokenStoreStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

const DUMMY_HASH = sha256Hex('hik_dummy_placeholder_for_timing');

export function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function tokenHash(token: string): string {
    return `sha256:${sha256Hex(token)}`;
}

/** Constant-time comparison of two sha256:hex hashes. */
export function hashesEqual(left: string, right: string): boolean {
    const a = hashBytes(left);
    const b = hashBytes(right);
    if (a.length !== b.length) {
        timingSafeEqual(a.length === 32 ? a : Buffer.alloc(32), Buffer.alloc(32));
        return false;
    }
    return timingSafeEqual(a, b);
}

function hashBytes(hash: string): Buffer {
    const hex = hash.startsWith('sha256:') ? hash.slice(7) : hash;
    const bytes = Buffer.from(hex, 'hex');
    return bytes.length === 32 ? bytes : Buffer.alloc(32);
}

export function isApiScope(value: string): value is ApiScope {
    return (API_SCOPES as readonly string[]).includes(value);
}

export function parseScopes(value: unknown): ApiScope[] {
    const list = Array.isArray(value) ? value : value ? [value] : [];
    return API_SCOPES.filter((scope) => list.includes(scope));
}

/** admin grants every other scope. */
export function hasScope(scopes: readonly ApiScope[], needed: ApiScope): boolean {
    if (scopes.includes('admin')) return true;
    return scopes.includes(needed);
}

/** Parses a Bearer header or a raw token. Returns undefined if the header is missing or empty. */
export function parseBearer(authorization: string | undefined): string | undefined {
    if (!authorization) return undefined;
    const match = authorization.match(/^Bearer\s+(\S+)/i);
    const token = match ? match[1] : authorization.trim();
    return token || undefined;
}

function newId(): string {
    return `tok_${randomBytes(8).toString('hex')}`;
}

function newTokenValue(): { token: string; prefix: string; hash: string } {
    const prefix = `hik_${randomBytes(4).toString('hex')}`;
    const secret = randomBytes(24).toString('base64url');
    const token = `${prefix}_${secret}`;
    return { token, prefix, hash: tokenHash(token) };
}

function prefixOf(token: string): string | undefined {
    const match = token.match(/^(hik_[0-9a-f]{8})_/i);
    return match?.[1];
}

export type TokenStoreEvent = { type: 'revoked' | 'rotated'; id: string };

/** Named-token store backed by plugin storage. */
export class TokenStore {
    private records: StoredApiToken[] = [];
    private reveal: TokenReveal | undefined;
    /** Pending name/scopes typed in the settings UI before Create is pressed. */
    pendingName = '';
    pendingScopes: ApiScope[] = ['read'];
    private lastUsedDirty = false;
    private lastUsedTimer: NodeJS.Timeout | undefined;
    private readonly changeListeners = new Set<(event: TokenStoreEvent) => void>();

    constructor(private readonly storage: TokenStoreStorage) {
        this.load();
    }

    list(): StoredApiToken[] {
        return this.records.map((r) => ({ ...r, scopes: [...r.scopes] }));
    }

    pendingReveal(): TokenReveal | undefined {
        return this.reveal;
    }

    dismissReveal(): void {
        this.reveal = undefined;
    }

    /**
     * Creates a token. The plaintext is returned and held for the settings UI
     * until dismissReveal(); only the hash and prefix are stored.
     */
    create(name: string, scopes: ApiScope[]): { record: StoredApiToken; token: string } {
        const trimmed = name.trim();
        if (!trimmed) throw new Error('A token name is required');
        const uniqueScopes = parseScopes(scopes);
        if (uniqueScopes.length === 0) throw new Error('Select at least one scope');
        const { token, prefix, hash } = newTokenValue();
        const record: StoredApiToken = {
            id: newId(),
            name: trimmed,
            prefix,
            hash,
            scopes: uniqueScopes,
            createdAt: new Date().toISOString(),
        };
        this.records.push(record);
        this.reveal = { id: record.id, name: record.name, token };
        this.pendingName = '';
        this.save();
        return { record, token };
    }

    revoke(id: string): boolean {
        const before = this.records.length;
        this.records = this.records.filter((r) => r.id !== id);
        if (this.reveal?.id === id) this.reveal = undefined;
        if (this.records.length === before) return false;
        this.save();
        this.emit({ type: 'revoked', id });
        return true;
    }

    /**
     * Replaces the secret (and prefix) of an existing token. The old value
     * stops working immediately. The new plaintext is revealed once.
     */
    rotate(id: string): { record: StoredApiToken; token: string } | undefined {
        const record = this.records.find((r) => r.id === id);
        if (!record) return undefined;
        const { token, prefix, hash } = newTokenValue();
        record.prefix = prefix;
        record.hash = hash;
        record.lastUsedAt = undefined;
        this.reveal = { id: record.id, name: record.name, token };
        this.save();
        this.emit({ type: 'rotated', id: record.id });
        return { record, token };
    }

    onChange(listener: (event: TokenStoreEvent) => void): () => void {
        this.changeListeners.add(listener);
        return () => this.changeListeners.delete(listener);
    }

    /**
     * Verifies a presented token in constant time (against every stored hash
     * with the same prefix, plus a dummy compare when none match).
     */
    verify(token: string | undefined): VerifiedToken | undefined {
        if (!token) {
            hashesEqual(tokenHash('hik_invalid_empty'), `sha256:${DUMMY_HASH}`);
            return undefined;
        }
        const prefix = prefixOf(token);
        const presented = tokenHash(token);
        let matched: StoredApiToken | undefined;
        const candidates = prefix ? this.records.filter((r) => r.prefix === prefix) : [];
        if (candidates.length === 0) {
            hashesEqual(presented, `sha256:${DUMMY_HASH}`);
            return undefined;
        }
        for (const record of candidates) {
            if (hashesEqual(presented, record.hash)) matched = record;
        }
        if (!matched) return undefined;
        matched.lastUsedAt = new Date().toISOString();
        this.scheduleSaveLastUsed();
        return { id: matched.id, name: matched.name, scopes: [...matched.scopes] };
    }

    private emit(event: TokenStoreEvent): void {
        for (const listener of this.changeListeners) {
            try {
                listener(event);
            } catch {
                // listeners must not break the store
            }
        }
    }

    private scheduleSaveLastUsed(): void {
        this.lastUsedDirty = true;
        if (this.lastUsedTimer) return;
        this.lastUsedTimer = setTimeout(() => {
            this.lastUsedTimer = undefined;
            if (this.lastUsedDirty) {
                this.lastUsedDirty = false;
                this.save();
            }
        }, 1000);
    }

    flush(): void {
        if (this.lastUsedTimer) {
            clearTimeout(this.lastUsedTimer);
            this.lastUsedTimer = undefined;
        }
        if (this.lastUsedDirty) {
            this.lastUsedDirty = false;
            this.save();
        }
    }

    private load(): void {
        const raw = this.storage.getItem(TOKEN_STORAGE_KEY);
        if (!raw) return;
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (!Array.isArray(parsed)) return;
            this.records = parsed
                .filter((row) => row && typeof row === 'object' && typeof (row as StoredApiToken).hash === 'string')
                .map((row) => {
                    const r = row as StoredApiToken;
                    return {
                        id: String(r.id || newId()),
                        name: String(r.name || 'token'),
                        prefix: String(r.prefix || ''),
                        hash: r.hash,
                        scopes: parseScopes(r.scopes),
                        createdAt: String(r.createdAt || new Date().toISOString()),
                        lastUsedAt: r.lastUsedAt,
                    };
                });
        } catch {
            this.records = [];
        }
    }

    private save(): void {
        this.storage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(this.records));
    }
}
