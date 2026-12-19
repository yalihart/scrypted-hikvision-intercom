/**
 * One-line structured log messages: `scope: message key=value ...`.
 * Values that are undefined, null, or empty are omitted. Values that
 * contain whitespace, quotes, control characters or U+2028/U+2029 are quoted and escaped
 * so they cannot split the line.
 */

export type LogValue = string | number | boolean | undefined | null;

function needsLogQuotes(text: string): boolean {
    for (const char of text) {
        const code = char.charCodeAt(0);
        if (code <= 0x20 || code === 0x22 || code === 0x5c || code === 0x2028 || code === 0x2029 || /\s/.test(char))
            return true;
    }
    return false;
}

/** Quotes and escapes a field value when it would be ambiguous or break the line. */
export function escapeLogValue(value: string | number | boolean): string {
    const text = String(value);
    if (!needsLogQuotes(text)) return text;
    let escaped = '';
    for (const char of text) {
        const code = char.charCodeAt(0);
        if (char === '\\') escaped += '\\\\';
        else if (char === '"') escaped += '\\"';
        else if (char === '\n') escaped += '\\n';
        else if (char === '\r') escaped += '\\r';
        else if (char === '\t') escaped += '\\t';
        else if (code < 0x20) escaped += `\\x${code.toString(16).padStart(2, '0')}`;
        else if (code === 0x2028) escaped += '\\u2028';
        else if (code === 0x2029) escaped += '\\u2029';
        else escaped += char;
    }
    return `"${escaped}"`;
}

export function formatLog(scope: string, message: string, fields?: Record<string, LogValue>): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(fields ?? {})) {
        if (value === undefined || value === null || value === '') continue;
        parts.push(`${key}=${escapeLogValue(value)}`);
    }
    return parts.length ? `${scope}: ${message} ${parts.join(' ')}` : `${scope}: ${message}`;
}
