/**
 * Parse and build SIP/2.0 messages, and redact secrets before they are logged.
 *
 * Header lookup is case-insensitive. Repeated headers (Via) are kept in order.
 */

export type SipKind = 'request' | 'response';

export interface SipHeader {
    name: string;
    value: string;
}

export interface SipMessage {
    kind: SipKind;
    /** Request method, or undefined on a response. */
    method?: string;
    /** Request URI, or undefined on a response. */
    uri?: string;
    /** Response status, or undefined on a request. */
    status?: number;
    /** Response reason phrase. */
    reason?: string;
    headers: SipHeader[];
    body: string;
}

const SECRET_HEADER = /^(authorization|proxy-authorization|www-authenticate)$/i;

/** Header value, or undefined if it is missing. */
/** Every header value with this name (case-insensitive). */
export function headers(message: SipMessage, name: string): string[] {
    const want = name.toLowerCase();
    return message.headers.filter((h) => h.name.toLowerCase() === want).map((h) => h.value);
}

export function header(message: SipMessage, name: string): string | undefined {
    const want = name.toLowerCase();
    return message.headers.find((h) => h.name.toLowerCase() === want)?.value;
}

/** Every header of that name, in order. */
export function allHeaders(message: SipMessage, name: string): string[] {
    const want = name.toLowerCase();
    return message.headers.filter((h) => h.name.toLowerCase() === want).map((h) => h.value);
}

/** Replaces or appends a header. */
export function setHeader(message: SipMessage, name: string, value: string): void {
    const want = name.toLowerCase();
    const index = message.headers.findIndex((h) => h.name.toLowerCase() === want);
    if (index >= 0) message.headers[index] = { name, value };
    else message.headers.push({ name, value });
}

/** Adds a header without removing existing ones of the same name. */
export function addHeader(message: SipMessage, name: string, value: string): void {
    message.headers.push({ name, value });
}

/** RFC 3261 compact header forms. Expanded at parse time so lookups use the long name. */
const COMPACT_HEADERS: Record<string, string> = {
    i: 'Call-ID',
    v: 'Via',
    f: 'From',
    t: 'To',
    m: 'Contact',
    l: 'Content-Length',
    c: 'Content-Type',
    k: 'Supported',
};

function expandHeaderName(name: string): string {
    return COMPACT_HEADERS[name.toLowerCase()] ?? name;
}

function unfoldLines(head: string): string[] {
    const raw = head.split('\n');
    const lines: string[] = [];
    for (const line of raw) {
        if (lines.length > 0 && /^[ \t]/.test(line)) {
            lines[lines.length - 1] += ' ' + line.trim();
        } else {
            lines.push(line);
        }
    }
    return lines;
}

/**
 * Parses a SIP request or response. Accepts CRLF or LF line endings.
 * Throws if the start line is not a SIP request or response.
 */
export function parseSip(raw: string): SipMessage {
    const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const split = normalized.indexOf('\n\n');
    const head = split >= 0 ? normalized.slice(0, split) : normalized;
    const body = split >= 0 ? normalized.slice(split + 2).replace(/^\n/, '') : '';
    const lines = unfoldLines(head);
    const start = (lines[0] ?? '').trim();
    if (!start) throw new Error('empty SIP message');

    const headers: SipHeader[] = [];
    for (const line of lines.slice(1)) {
        if (!line.trim()) continue;
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        headers.push({
            name: expandHeaderName(line.slice(0, colon).trim()),
            value: line.slice(colon + 1).trim(),
        });
    }

    const response = /^SIP\/2\.0\s+(\d{3})\s*(.*)$/.exec(start);
    if (response) {
        return { kind: 'response', status: parseInt(response[1], 10), reason: response[2].trim(), headers, body };
    }
    const request = /^([A-Z]+)\s+(\S+)\s+SIP\/2\.0$/.exec(start);
    if (request) {
        return { kind: 'request', method: request[1], uri: request[2], headers, body };
    }
    throw new Error(`not a SIP start line: ${start}`);
}

/** Serializes a SIP message with CRLF and a correct Content-Length. */
export function formatSip(message: SipMessage): string {
    const start =
        message.kind === 'response'
            ? `SIP/2.0 ${message.status} ${message.reason ?? ''}`.trim()
            : `${message.method} ${message.uri} SIP/2.0`;
    const headers = message.headers.filter((h) => h.name.toLowerCase() !== 'content-length');
    const body = message.body ?? '';
    headers.push({ name: 'Content-Length', value: String(Buffer.byteLength(body, 'utf8')) });
    const lines = [start, ...headers.map((h) => `${h.name}: ${h.value}`), '', body];
    return lines.join('\r\n');
}

/** Start line, for logs (no body, no secrets). */
export function startLine(message: SipMessage): string {
    return message.kind === 'response'
        ? `SIP/2.0 ${message.status} ${message.reason ?? ''}`.trim()
        : `${message.method} ${message.uri} SIP/2.0`;
}

/**
 * Redacts digest responses, cnonces, and password-bearing fields so a message
 * is safe to write to a log. The original string is not modified.
 */
export function redactSip(raw: string): string {
    return raw
        .replace(/(response\s*=\s*")[^"]*(")/gi, '$1REDACTED$2')
        .replace(/(cnonce\s*=\s*")[^"]*(")/gi, '$1REDACTED$2')
        .replace(/(<(?:password|regPassword|authPassword)(?:\s[^>]*)?>)[^<]*(<\/)/gi, '$1[REDACTED]$2')
        .replace(/("(?:password|regPassword|authPassword)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
}

/** True if this header is likely to contain a digest or a password. */
export function isSecretHeader(name: string): boolean {
    return SECRET_HEADER.test(name);
}
