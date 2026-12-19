import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fail, hostError, ok, type Result } from '../src/sdk/errors';
import type { IsapiResponse } from '../src/sdk/protocol';
import type { IsapiTransport } from '../src/isapi-tunnel';
import {
    createIsapiTransport,
    FallbackIsapiTransport,
    isTransportFailure,
    isIsapiTransportAvailable,
    ISAPI_TRANSPORT_FALLBACK,
    ISAPI_TRANSPORT_HTTP,
    ISAPI_TRANSPORT_SDK,
} from '../src/isapi-transport';

function transport(result: Result<IsapiResponse>, calls: string[], name: string): IsapiTransport {
    return {
        request: async () => {
            calls.push(name);
            return result;
        },
    };
}

test('fallback uses HTTP only after a transport/SDK failure, not after a successful ISAPI error document', async () => {
    const calls: string[] = [];
    const sdkFail = transport(fail(hostError('ISAPI', 'timed out')), calls, 'sdk');
    const httpOk = transport(ok({ body: '<ok/>', status: 'OK' }), calls, 'http');
    const fallback = new FallbackIsapiTransport(sdkFail, httpOk);
    const result = await fallback.request({ method: 'GET', path: '/ISAPI/System/deviceInfo' });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, ['sdk', 'http']);

    const calls2: string[] = [];
    const sdkDoc = transport(
        ok({ body: '<ResponseStatus><statusCode>4</statusCode></ResponseStatus>', status: 'Invalid Operation' }),
        calls2,
        'sdk',
    );
    const unused = transport(ok({ body: 'nope', status: '' }), calls2, 'http');
    const result2 = await new FallbackIsapiTransport(sdkDoc, unused).request({ method: 'GET', path: '/ISAPI/x' });
    assert.equal(result2.ok, true);
    if (result2.ok) assert.equal(result2.value.body.includes('statusCode'), true);
    assert.deepEqual(calls2, ['sdk']);
});

test('isTransportFailure is true for host/transient/session only', () => {
    assert.equal(isTransportFailure(hostError('ISAPI', 'down')), true);
    assert.equal(isTransportFailure({ code: 29, name: 'n', kind: 'refused', operation: 'isapi' }), false);
});

test('createIsapiTransport selects HTTP or fallback', async () => {
    const calls: string[] = [];
    const sdk = transport(ok({ body: 'sdk', status: '' }), calls, 'sdk');
    const http = transport(ok({ body: 'http', status: '' }), calls, 'http');
    const httpOnly = createIsapiTransport(ISAPI_TRANSPORT_HTTP, sdk, http);
    const r = await httpOnly.request({ method: 'GET', path: '/ISAPI/x' });
    assert.equal(r.ok && r.value.body, 'http');
    const fb = createIsapiTransport(ISAPI_TRANSPORT_FALLBACK, sdk, http);
    await fb.request({ method: 'GET', path: '/ISAPI/x' });
    assert.ok(calls.includes('sdk'));
});

test('fallback does not repeat a write after an SDK transport failure', async () => {
    const calls: string[] = [];
    const sdkFail = transport(fail(hostError('ISAPI', 'timed out')), calls, 'sdk');
    const httpOk = transport(ok({ body: '<ok/>', status: 'OK' }), calls, 'http');
    const fallback = new FallbackIsapiTransport(sdkFail, httpOk);
    const written = await fallback.request({
        method: 'PUT',
        path: '/ISAPI/AccessControl/RemoteControl/door/1',
        body: '<RemoteControlDoor><cmd>open</cmd></RemoteControlDoor>',
    });
    assert.equal(written.ok, false);
    assert.deepEqual(calls, ['sdk']);
    const read = await fallback.request({ method: 'GET', path: '/ISAPI/System/deviceInfo' });
    assert.equal(read.ok, true);
    assert.deepEqual(calls, ['sdk', 'sdk', 'http']);
});

test('isIsapiTransportAvailable reflects a real HTTP or SDK path', () => {
    assert.equal(isIsapiTransportAvailable(ISAPI_TRANSPORT_HTTP, { http: false, sdk: true }), false);
    assert.equal(isIsapiTransportAvailable(ISAPI_TRANSPORT_HTTP, { http: true, sdk: false }), true);
    assert.equal(isIsapiTransportAvailable(ISAPI_TRANSPORT_SDK, { http: true, sdk: false }), false);
    assert.equal(isIsapiTransportAvailable(ISAPI_TRANSPORT_SDK, { http: false, sdk: true }), true);
    assert.equal(isIsapiTransportAvailable(ISAPI_TRANSPORT_FALLBACK, { http: false, sdk: false }), false);
    assert.equal(isIsapiTransportAvailable(ISAPI_TRANSPORT_FALLBACK, { http: true, sdk: false }), true);
    assert.equal(isIsapiTransportAvailable(ISAPI_TRANSPORT_FALLBACK, { http: false, sdk: true }), true);
});
