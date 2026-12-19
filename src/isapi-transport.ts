/**
 * Chooses how the plugin talks ISAPI: the SDK tunnel, a direct HTTP client, or
 * the SDK with an HTTP fallback after a transport/SDK failure (not after a
 * definitive ISAPI 4xx document).
 */

import { fail, hostError, type Result, type SdkError } from './sdk/errors';
import type { IsapiRequest, IsapiResponse } from './sdk/protocol';
import type { IsapiTransport } from './isapi-tunnel';

export const ISAPI_TRANSPORT_SDK = 'SDK tunnel';
export const ISAPI_TRANSPORT_HTTP = 'HTTP';
export const ISAPI_TRANSPORT_FALLBACK = 'SDK with HTTP fallback';
export const ISAPI_TRANSPORT_CHOICES = [ISAPI_TRANSPORT_SDK, ISAPI_TRANSPORT_HTTP, ISAPI_TRANSPORT_FALLBACK] as const;
export type IsapiTransportChoice = (typeof ISAPI_TRANSPORT_CHOICES)[number];

/** Failures that are about reaching the device, not about the ISAPI document it returned. */
export function isTransportFailure(error: SdkError): boolean {
    return error.kind === 'transient' || error.kind === 'host' || error.kind === 'session';
}

/** SDK first; HTTP only when the SDK call itself failed to complete. */
export class FallbackIsapiTransport implements IsapiTransport {
    constructor(
        private readonly primary: IsapiTransport,
        private readonly fallback: IsapiTransport,
    ) {}

    async request(request: IsapiRequest): Promise<Result<IsapiResponse>> {
        const first = await this.primary.request(request);
        if (first.ok) return first;
        if (!isTransportFailure(first.error)) return first;
        // Don't repeat a door open or other write if the SDK may already have applied it.
        if (request.method !== 'GET') return first;
        const second = await this.fallback.request(request);
        if (second.ok) return second;
        return fail(second.error);
    }
}

/** Whether the chosen ISAPI path can actually send a request right now. */
export function isIsapiTransportAvailable(
    choice: IsapiTransportChoice,
    ready: { http: boolean; sdk: boolean },
): boolean {
    if (choice === ISAPI_TRANSPORT_HTTP) return ready.http;
    if (choice === ISAPI_TRANSPORT_SDK) return ready.sdk;
    return ready.http || ready.sdk;
}

/** Wraps a request function as an IsapiTransport. */

export function wrapIsapiTransport(request: (request: IsapiRequest) => Promise<Result<IsapiResponse>>): IsapiTransport {
    return { request };
}

export function createIsapiTransport(
    choice: IsapiTransportChoice,
    sdk: IsapiTransport | undefined,
    http: IsapiTransport | undefined,
): IsapiTransport {
    if (choice === ISAPI_TRANSPORT_HTTP) {
        return (
            http ?? wrapIsapiTransport(async () => fail(hostError('ISAPI HTTP', 'HTTP transport is not configured')))
        );
    }
    if (choice === ISAPI_TRANSPORT_FALLBACK) {
        const primary = sdk ?? wrapIsapiTransport(async () => fail(hostError('ISAPI', 'SDK tunnel is not available')));
        const fallback =
            http ?? wrapIsapiTransport(async () => fail(hostError('ISAPI HTTP', 'HTTP transport is not configured')));
        return new FallbackIsapiTransport(primary, fallback);
    }
    return sdk ?? wrapIsapiTransport(async () => fail(hostError('ISAPI', 'SDK tunnel is not available')));
}
