/** Structured JSON error body for the local API. */

export type ApiErrorCode =
    | 'unauthorized'
    | 'forbidden'
    | 'not_found'
    | 'validation'
    | 'no_call'
    | 'conflict'
    | 'internal'
    | 'rate_limited'
    | 'unsupported_media_type'
    | 'too_many_clients'
    | 'too_many_sessions'
    | 'talk_busy'
    | 'media_unavailable'
    | 'invalid_host';

export interface ApiErrorBody {
    error: {
        code: ApiErrorCode;
        message: string;
        details?: Record<string, unknown>;
    };
}

export class ApiError extends Error {
    constructor(
        readonly status: number,
        readonly code: ApiErrorCode,
        message: string,
        readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'ApiError';
    }

    toJSON(): ApiErrorBody {
        // Never send internal diagnostics to the client.
        if (this.code === 'internal') return { error: { code: this.code, message: 'Internal error' } };
        return { error: { code: this.code, message: this.message, details: this.details } };
    }
}

export function apiError(
    status: number,
    code: ApiErrorCode,
    message: string,
    details?: Record<string, unknown>,
): ApiError {
    return new ApiError(status, code, message, details);
}
