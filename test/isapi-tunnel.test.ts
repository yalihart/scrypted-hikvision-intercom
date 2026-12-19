import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_DOOR_CAPABILITIES,
    IsapiTunnel,
    parseCallStatus,
    parseDeviceInfo,
    parseDoorCapabilities,
    parseIsapiStatus,
    isapiStatusOk,
    parseIsapiReply,
} from '../src/isapi-tunnel';
import { fail, hostError, ok } from '../src/sdk/errors';
import type { IsapiResponse } from '../src/sdk/protocol';

test('ResponseStatus is read from JSON and from XML', () => {
    assert.deepEqual(parseIsapiStatus('{"statusCode":1,"statusString":"OK","subStatusCode":"ok"}'), {
        statusCode: 1,
        statusString: 'OK',
        subStatusCode: 'ok',
        errorCode: undefined,
        errorMsg: undefined,
    });
    const xml =
        '<ResponseStatus version="2.0"><statusCode>4</statusCode><subStatusCode>notSupport</subStatusCode></ResponseStatus>';
    assert.equal(parseIsapiStatus(xml).statusCode, 4);
    assert.equal(parseIsapiStatus(xml).subStatusCode, 'notSupport');
    assert.deepEqual(parseIsapiStatus(''), {});
});

test('door capabilities give the door range and commands', () => {
    const xml =
        '<RemoteControlDoor><doorNo min="1" max="2"></doorNo><cmd opt="open,close,alwaysOpen,alwaysClose,visitorCallLadder"></cmd></RemoteControlDoor>';
    assert.deepEqual(parseDoorCapabilities(xml), {
        doorMin: 1,
        doorMax: 2,
        commands: ['open', 'close', 'alwaysOpen', 'alwaysClose', 'visitorCallLadder'],
    });
    assert.deepEqual(parseDoorCapabilities('<x/>'), DEFAULT_DOOR_CAPABILITIES);
});

test('call status is read from the JSON document; anything else is unknown', () => {
    assert.equal(parseCallStatus('{"CallStatus":{"status":"ring"}}'), 'ring');
    assert.equal(parseCallStatus('{"CallStatus":{}}'), 'unknown');
    assert.equal(parseCallStatus('<html>'), 'unknown');
});

test('device info is read from the deviceInfo XML', () => {
    const xml =
        '<DeviceInfo><deviceName>OUTDOOR STATION</deviceName><model>DS-KV9503-WBE1</model><firmwareVersion>V2.3.13</firmwareVersion><firmwareReleasedDate>build 260828</firmwareReleasedDate></DeviceInfo>';
    const info = parseDeviceInfo(xml);
    assert.equal(info.model, 'DS-KV9503-WBE1');
    assert.equal(info.firmwareVersion, 'V2.3.13 build 260828');
});

test('the tunnel falls back to defaults when the station does not answer', async () => {
    const requests: string[] = [];
    const tunnel = new IsapiTunnel({
        request: async (request) => {
            requests.push(`${request.method} ${request.path}`);
            return fail(hostError('isapi', 'offline'));
        },
    });
    assert.equal(await tunnel.callStatus(), 'unknown');
    assert.deepEqual(await tunnel.doorCapabilities(), DEFAULT_DOOR_CAPABILITIES);
    assert.deepEqual(requests, [
        'GET /ISAPI/VideoIntercom/callStatus?format=json',
        'GET /ISAPI/AccessControl/RemoteControl/door/capabilities',
    ]);
});

test('the tunnel sends PUT bodies through the transport', async () => {
    let body = '';
    const tunnel = new IsapiTunnel({
        request: async (request) => {
            body = request.body ?? '';
            return ok({ status: '', body: '' } as IsapiResponse);
        },
    });
    await tunnel.put('/ISAPI/x', '<a/>');
    assert.equal(body, '<a/>');
});

test('callSignal succeeds when statusCode is 1 or absent, and fails otherwise', async () => {
    const replies: string[] = [];
    const tunnel = new IsapiTunnel({
        request: async () => {
            const body = replies.shift() ?? '';
            return ok({ status: body, body } as IsapiResponse);
        },
    });

    replies.push('');
    const absent = await tunnel.callSignal('hangUp');
    assert.equal(absent.ok, true);

    replies.push('{"requestURL":"/ISAPI/VideoIntercom/callSignal","statusCode":1,"statusString":"OK"}');
    const okStatus = await tunnel.callSignal('reject');
    assert.equal(okStatus.ok, true);

    replies.push(
        '{"requestURL":"/ISAPI/VideoIntercom/callSignal","statusCode":4,"statusString":"Invalid Operation","subStatusCode":"notSupport"}',
    );
    const refused = await tunnel.callSignal('cancel');
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.match(refused.error.detail ?? '', /notSupport|Invalid Operation|4/);

    assert.equal(isapiStatusOk({}), true);
    assert.equal(isapiStatusOk({ statusCode: 1 }), true);
    assert.equal(isapiStatusOk({ statusCode: 4 }), false);
});

test('callSignal reads the HTTP body first when status is only a statusString', async () => {
    const tunnel = new IsapiTunnel({
        request: async () =>
            ok({
                status: 'Invalid Operation',
                body: '{"requestURL":"/ISAPI/VideoIntercom/callSignal","statusCode":4,"statusString":"Invalid Operation","subStatusCode":"notSupport"}',
            } as IsapiResponse),
    });
    const refused = await tunnel.callSignal('hangUp');
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.match(refused.error.detail ?? '', /notSupport|Invalid Operation|4/);

    const okTunnel = new IsapiTunnel({
        request: async () =>
            ok({
                status: 'OK',
                body: '{"requestURL":"/ISAPI/VideoIntercom/callSignal","statusCode":1,"statusString":"OK","subStatusCode":"ok"}',
            } as IsapiResponse),
    });
    const accepted = await okTunnel.callSignal('reject');
    assert.equal(accepted.ok, true);

    // SDK-shaped reply: document in status, empty body.
    const sdkTunnel = new IsapiTunnel({
        request: async () =>
            ok({
                status: '<ResponseStatus><statusCode>4</statusCode><subStatusCode>notSupport</subStatusCode></ResponseStatus>',
                body: '',
            } as IsapiResponse),
    });
    const sdkRefused = await sdkTunnel.callSignal('cancel');
    assert.equal(sdkRefused.ok, false);

    const parsed = parseIsapiReply({
        status: 'Invalid Operation',
        body: '{"statusCode":4,"statusString":"Invalid Operation","subStatusCode":"notSupport"}',
    });
    assert.equal(parsed.statusCode, 4);
    assert.equal(parsed.subStatusCode, 'notSupport');
});
