/**
 * SIP Digest authentication (RFC 2617 / RFC 2069).
 *
 * The KV9503 indoor registrar (HKVS/2.0.0 on UDP 5065) challenges with MD5,
 * no qop, and expects the digest URI sip:<indoor>@<host>:<port>. A qop=auth
 * path is implemented for completeness but is not what this unit sent.
 *
 * Never logs the password or the computed response.
 */

import { createHash, randomBytes } from 'node:crypto';

export interface DigestChallenge {
    realm: string;
    nonce: string;
    opaque?: string;
    algorithm: string;
    qop?: string;
    stale?: string;
}

export interface DigestParams {
    username: string;
    password: string;
    method: string;
    uri: string;
    challenge: DigestChallenge;
    /** Hex cnonce; generated when qop is used and none is provided. */
    cnonce?: string;
    nc?: string;
}

function md5(text: string): string {
    return createHash('md5').update(text, 'utf8').digest('hex');
}

function unquote(value: string): string {
    return value.replace(/^"|"$/g, '');
}

/** Parses a WWW-Authenticate or Proxy-Authenticate Digest challenge. */
export function parseDigestChallenge(header: string): DigestChallenge {
    const body = header.replace(/^Digest\s+/i, '');
    const fields: Record<string, string> = {};
    const re = /([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"]*)"|([^,\s]+))/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(body))) {
        fields[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : match[3];
    }
    if (!fields.realm || !fields.nonce) throw new Error('digest challenge missing realm or nonce');
    const qop = preferredQop(fields.qop);
    return {
        realm: unquote(fields.realm),
        nonce: unquote(fields.nonce),
        opaque: fields.opaque !== undefined ? unquote(fields.opaque) : undefined,
        algorithm: (fields.algorithm ?? 'MD5').toUpperCase(),
        qop,
        stale: fields.stale,
    };
}

/** Digest URI used by the working indoor REGISTER: sip:<number>@<host>:<port>. */
export function indoorDigestUri(number: string, host: string, port: number): string {
    return `sip:${number}@${host}:${port}`;
}

/** Prefer qop=auth from a comma-separated list; other values are left as-is and rejected later. */
function preferredQop(raw: string | undefined): string | undefined {
    if (!raw) return undefined;
    const list = raw
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    if (list.includes('auth')) return 'auth';
    return list[0];
}

function assertSupportedDigest(challenge: DigestChallenge): void {
    const algorithm = (challenge.algorithm || 'MD5').toUpperCase();
    if (algorithm !== 'MD5') throw new Error(`unsupported digest algorithm: ${challenge.algorithm}`);
    if (challenge.qop && challenge.qop.toLowerCase() !== 'auth') {
        throw new Error(`unsupported digest qop: ${challenge.qop}`);
    }
}

/** The hex digest-response (never log this). */
export function digestResponse(params: DigestParams): string {
    const { username, password, method, uri, challenge } = params;
    assertSupportedDigest(challenge);
    const ha1 = md5(`${username}:${challenge.realm}:${password}`);
    const ha2 = md5(`${method}:${uri}`);
    if (challenge.qop) {
        const nc = params.nc ?? '00000001';
        const cnonce = params.cnonce ?? randomBytes(8).toString('hex');
        return md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${challenge.qop}:${ha2}`);
    }
    return md5(`${ha1}:${challenge.nonce}:${ha2}`);
}

/** Builds an Authorization: Digest header value. */
export function authorizationHeader(params: DigestParams): string {
    const cnonce = params.challenge.qop ? (params.cnonce ?? randomBytes(8).toString('hex')) : params.cnonce;
    const nc = params.challenge.qop ? (params.nc ?? '00000001') : params.nc;
    const response = digestResponse({ ...params, cnonce, nc });
    const parts = [
        `Digest username="${params.username}"`,
        `realm="${params.challenge.realm}"`,
        `nonce="${params.challenge.nonce}"`,
        `uri="${params.uri}"`,
        `response="${response}"`,
        `algorithm=${params.challenge.algorithm || 'MD5'}`,
    ];
    if (params.challenge.qop) {
        parts.push(`qop=${params.challenge.qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
    }
    if (params.challenge.opaque !== undefined) parts.push(`opaque="${params.challenge.opaque}"`);
    return parts.join(',');
}
