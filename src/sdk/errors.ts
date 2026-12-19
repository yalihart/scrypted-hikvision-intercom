/**
 * HCNetSDK error codes (NET_DVR_GetLastError) mapped to what the plugin should do.
 * Source: https://open.hikvision.com/hardware/definitions/NET_DVR_GetLastError.html
 */

/** How the plugin reacts to an error. */
export type SdkErrorKind =
    | 'auth' // wrong password or locked account: stop retrying, ask the user
    | 'transient' // network trouble: back off and log in again
    | 'session' // the login is gone: log in again once
    | 'busy' // the talk channel is in use by another client
    | 'unsupported' // the device does not support the call: try a fallback
    | 'refused' // the device refused the operation: log, do not retry
    | 'parameter' // our struct or arguments are wrong: a bug on our side
    | 'host' // the SDK host itself failed (library missing, worker crashed, timeout)
    | 'unknown';

interface ErrorInfo {
    name: string;
    kind: SdkErrorKind;
    hint?: string;
}

const KNOWN_ERRORS: Record<number, ErrorInfo> = {
    1: { name: 'NET_DVR_PASSWORD_ERROR', kind: 'auth', hint: 'Check the doorbell username and password.' },
    3: { name: 'NET_DVR_NOINIT', kind: 'host' },
    7: { name: 'NET_DVR_NETWORK_FAIL_CONNECT', kind: 'transient' },
    8: { name: 'NET_DVR_NETWORK_SEND_ERROR', kind: 'transient' },
    9: { name: 'NET_DVR_NETWORK_RECV_ERROR', kind: 'transient' },
    10: { name: 'NET_DVR_NETWORK_RECV_TIMEOUT', kind: 'transient' },
    12: { name: 'NET_DVR_ORDER_ERROR', kind: 'parameter' },
    17: { name: 'NET_DVR_PARAMETER_ERROR', kind: 'parameter' },
    23: { name: 'NET_DVR_NOSUPPORT', kind: 'unsupported' },
    29: {
        name: 'NET_DVR_DVROPRATEFAILED',
        kind: 'refused',
        hint: 'The doorbell refused the operation. Call signals may need the doorbell to be connected to Hik-Connect.',
    },
    31: {
        name: 'NET_DVR_DVRVOICEOPENED',
        kind: 'busy',
        hint: 'The talk channel is busy (Hik-Connect or another client may be talking).',
    },
    47: { name: 'NET_DVR_USERNOTEXIST', kind: 'session' },
    73: { name: 'NET_DVR_NETWORK_ERRORDATA', kind: 'transient' },
    102: { name: 'NET_DVR_USER_NOT_SUCC_LOGIN', kind: 'session' },
    153: {
        name: 'NET_DVR_USER_LOCKED',
        kind: 'auth',
        hint: 'The doorbell locked this account after failed logins. Wait for it to unlock, then check the password.',
    },
    154: { name: 'NET_DVR_INVALID_USERID', kind: 'session' },
};

/** A failed SDK call, with the raw code and what it means for the plugin. */
export interface SdkError {
    /** NET_DVR_GetLastError value, or -1 for host-side failures. */
    code: number;
    name: string;
    kind: SdkErrorKind;
    /** The SDK function (or host operation) that failed. */
    operation: string;
    /** Extra human-readable detail for the console. Never contains credentials. */
    detail?: string;
}

/** Success or failure of one SDK call. */
export type Result<T> = { ok: true; value: T } | { ok: false; error: SdkError };

/** Wraps a successful value. */
export function ok<T>(value: T): Result<T> {
    return { ok: true, value };
}

/** Builds an SdkError from a NET_DVR_GetLastError code. */
export function sdkError(operation: string, code: number, detail?: string): SdkError {
    const info = KNOWN_ERRORS[code];
    return {
        code,
        name: info?.name ?? `NET_DVR_ERROR_${code}`,
        kind: info?.kind ?? 'unknown',
        operation,
        detail: detail ?? info?.hint,
    };
}

/** Builds an SdkError for a failure in our own host (no SDK error code). */
export function hostError(operation: string, detail: string): SdkError {
    return { code: -1, name: 'HOST_ERROR', kind: 'host', operation, detail };
}

/** Wraps a failure. */
export function fail<T = never>(error: SdkError): Result<T> {
    return { ok: false, error };
}

/** True when retrying the same call after a backoff can help. */
export function isRetryable(error: SdkError): boolean {
    return error.kind === 'transient' || error.kind === 'session' || error.kind === 'host';
}

/** One console line for an error, for example "NET_DVR_Login_V40 failed: NET_DVR_PASSWORD_ERROR (1). Check ...". */
export function describeError(error: SdkError): string {
    const code = error.code >= 0 ? ` (${error.code})` : '';
    const detail = error.detail ? `. ${error.detail}` : '';
    return `${error.operation} failed: ${error.name}${code}${detail}`;
}

/** Turns a failed Result into a thrown Error, for Scrypted interface methods that must throw. */
export function unwrap<T>(result: Result<T>): T {
    if (result.ok) return result.value;
    throw new Error(describeError(result.error));
}
