/**
 * TLS certificate resolution for the local API on port 18789.
 *
 * Supports either user-supplied PEM cert/key paths or an auto-generated
 * self-signed ECDSA P-256 SAN certificate persisted in plugin storage so
 * clients pinning or trusting the cert keep working across reloads.
 * Private keys are never logged or returned in API responses.
 */

import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const TLS_CERT_STORAGE_KEY = 'localApiTlsAutoCert';
/** 825 days complies with Apple/browser maximum leaf certificate validity. */
export const AUTO_CERT_DAYS = 825;
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

export interface TlsStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

export interface TlsMaterial {
    cert: string;
    key: string;
    /** Public SHA-256 fingerprint (colon-separated uppercase hex). */
    fingerprintSha256: string;
    source: 'custom' | 'auto';
    sans?: string[];
    expiresAt?: string;
}

export interface TlsResolveOptions {
    enabled: boolean;
    certPath?: string;
    keyPath?: string;
    lanIp?: string;
    allowedHosts?: readonly string[];
    storage?: TlsStorage;
    now?: () => number;
}

interface StoredAutoCert {
    cert: string;
    key: string;
    sans: string[];
    expiresAt: string;
}

/** Computes the SHA-256 fingerprint of a PEM certificate. */
export function computeCertFingerprint(certPem: string): string {
    return new X509Certificate(certPem).fingerprint256;
}

/** Builds a deterministic, deduplicated SAN list for the local API listener. */
export function normalizeTlsSans(lanIp?: string, allowedHosts: readonly string[] = []): string[] {
    const entries = new Set<string>(['DNS:localhost', 'IP:127.0.0.1']);
    const addHost = (raw: string | undefined) => {
        const trimmed = (raw ?? '').trim();
        if (!trimmed || trimmed === '0.0.0.0' || trimmed === '::') return;
        if (isIP(trimmed)) {
            entries.add(`IP:${trimmed}`);
            return;
        }
        const lower = trimmed.toLowerCase();
        if (/^[a-z0-9.-]+$/.test(lower) && !lower.startsWith('.') && !lower.endsWith('.')) {
            entries.add(`DNS:${lower}`);
        }
    };
    addHost(lanIp);
    for (const host of allowedHosts) addHost(host);
    return [...entries].sort();
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function parseStoredAutoCert(raw: string | null | undefined): StoredAutoCert | undefined {
    if (!raw) return undefined;
    try {
        const parsed = JSON.parse(raw) as Partial<StoredAutoCert>;
        if (
            typeof parsed.cert === 'string' &&
            typeof parsed.key === 'string' &&
            Array.isArray(parsed.sans) &&
            parsed.sans.every((s) => typeof s === 'string')
        ) {
            return {
                cert: parsed.cert,
                key: parsed.key,
                sans: [...parsed.sans].sort(),
                expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : '',
            };
        }
    } catch {
        // corrupt storage; regenerate
    }
    return undefined;
}

/** Generates a self-signed ECDSA P-256 X.509 v3 certificate with SANs via openssl. */
export function generateSelfSignedCert(sans: readonly string[], days = AUTO_CERT_DAYS): TlsMaterial {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'hik-local-api-tls-'));
    try {
        const keyFile = path.join(dir, 'key.pem');
        const certFile = path.join(dir, 'cert.pem');
        execFileSync(
            'openssl',
            [
                'req',
                '-x509',
                '-newkey',
                'ec',
                '-pkeyopt',
                'ec_paramgen_curve:prime256v1',
                '-nodes',
                '-keyout',
                keyFile,
                '-out',
                certFile,
                '-days',
                String(days),
                '-subj',
                '/CN=Hikvision Doorbell Local API',
                '-addext',
                `subjectAltName=${sans.join(',')}`,
                '-addext',
                'basicConstraints=critical,CA:FALSE',
                '-addext',
                'keyUsage=critical,digitalSignature,keyEncipherment',
                '-addext',
                'extendedKeyUsage=serverAuth',
            ],
            { stdio: ['ignore', 'ignore', 'pipe'] },
        );
        const cert = readFileSync(certFile, 'utf8');
        const key = readFileSync(keyFile, 'utf8');
        const x509 = new X509Certificate(cert);
        return {
            cert,
            key,
            fingerprintSha256: x509.fingerprint256,
            source: 'auto',
            sans: [...sans],
            expiresAt: new Date(x509.validTo).toISOString(),
        };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * Resolves TLS cert/key material when TLS is enabled.
 * Returns undefined when TLS is disabled.
 */
export function resolveTlsMaterial(options: TlsResolveOptions): TlsMaterial | undefined {
    if (!options.enabled) return undefined;
    const certPath = (options.certPath ?? '').trim();
    const keyPath = (options.keyPath ?? '').trim();
    if (certPath || keyPath) {
        if (!certPath || !keyPath) {
            throw new Error(
                'Both TLS certificate path and private key path must be set when using a custom certificate',
            );
        }
        const cert = readFileSync(certPath, 'utf8');
        const key = readFileSync(keyPath, 'utf8');
        if (!cert.includes('-----BEGIN CERTIFICATE-----')) {
            throw new Error('TLS certificate file is not a valid PEM certificate');
        }
        if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(key)) {
            throw new Error('TLS private key file is not a valid PEM private key');
        }
        const x509 = new X509Certificate(cert);
        return {
            cert,
            key,
            fingerprintSha256: x509.fingerprint256,
            source: 'custom',
            expiresAt: new Date(x509.validTo).toISOString(),
        };
    }

    const now = (options.now ?? Date.now)();
    const sans = normalizeTlsSans(options.lanIp, options.allowedHosts);
    const stored = parseStoredAutoCert(options.storage?.getItem(TLS_CERT_STORAGE_KEY));
    if (stored && sameStringList(stored.sans, sans)) {
        try {
            const x509 = new X509Certificate(stored.cert);
            const validToMs = Date.parse(x509.validTo);
            if (Number.isFinite(validToMs) && validToMs - now > RENEW_BEFORE_MS) {
                return {
                    cert: stored.cert,
                    key: stored.key,
                    fingerprintSha256: x509.fingerprint256,
                    source: 'auto',
                    sans: stored.sans,
                    expiresAt: new Date(validToMs).toISOString(),
                };
            }
        } catch {
            // regenerate invalid stored cert
        }
    }

    const fresh = generateSelfSignedCert(sans);
    options.storage?.setItem(
        TLS_CERT_STORAGE_KEY,
        JSON.stringify({
            cert: fresh.cert,
            key: fresh.key,
            sans: fresh.sans ?? sans,
            expiresAt: fresh.expiresAt ?? '',
        } satisfies StoredAutoCert),
    );
    return fresh;
}
