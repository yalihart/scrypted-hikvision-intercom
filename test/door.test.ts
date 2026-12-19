import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DoorController, isapiDoorCommand } from '../src/door';
import { DEFAULT_DOOR_CAPABILITIES } from '../src/isapi-tunnel';
import { fail, ok, sdkError, type Result } from '../src/sdk/errors';
import type { IsapiResponse } from '../src/sdk/protocol';
import { recordingConsole } from './helpers/fakes';

function door(options: { gateway: Result<void>; isapi?: Result<IsapiResponse>; commands?: string[] }) {
    const calls: string[] = [];
    const controller = new DoorController({
        controlGateway: async (lockIndex, command) => {
            calls.push(`gateway ${lockIndex} ${command}`);
            return options.gateway;
        },
        isapiPut: async (path, body) => {
            calls.push(`PUT ${path} ${body}`);
            return options.isapi ?? fail(sdkError('NET_DVR_STDXMLConfig', 23));
        },
        readCapabilities: async () => ({
            ...DEFAULT_DOOR_CAPABILITIES,
            commands: options.commands ?? DEFAULT_DOOR_CAPABILITIES.commands,
        }),
        console: recordingConsole(),
    });
    return { controller, calls };
}

test('open goes over the SDK gateway with a 0-based lock index', async () => {
    const { controller, calls } = door({ gateway: ok(undefined) });
    await controller.control(1, 'open');
    assert.deepEqual(calls, ['gateway 0 1']);
});

test('if the SDK gateway fails, ISAPI over the SDK is tried', async () => {
    const isapi = ok({
        status: '',
        body: '<ResponseStatus><statusCode>1</statusCode></ResponseStatus>',
    } as IsapiResponse);
    const { controller, calls } = door({ gateway: fail(sdkError('NET_DVR_ControlGateway', 23)), isapi });
    await controller.control(2, 'open');
    assert.deepEqual(calls, [
        'gateway 1 1',
        'PUT /ISAPI/AccessControl/RemoteControl/door/2 <RemoteControlDoor><cmd>open</cmd></RemoteControlDoor>',
    ]);
});

test('close uses "resume" on stations without a close command', () => {
    assert.equal(isapiDoorCommand('close', { ...DEFAULT_DOOR_CAPABILITIES, commands: ['open', 'resume'] }), 'resume');
    assert.equal(isapiDoorCommand('close', DEFAULT_DOOR_CAPABILITIES), 'close');
});

test('a refusal from both paths throws a readable error', async () => {
    const isapi = ok({ status: '', body: '{"statusCode":4,"subStatusCode":"notSupport"}' } as IsapiResponse);
    const { controller } = door({ gateway: fail(sdkError('NET_DVR_ControlGateway', 23)), isapi });
    await assert.rejects(controller.control(1, 'close'), /Door 1 close refused: notSupport/);
});

test('a refusal over the HTTP response shape (statusString in status, document in body) is still a failure', async () => {
    const isapi = ok({
        status: 'Invalid Operation',
        body: '{"statusCode":4,"statusString":"Invalid Operation","subStatusCode":"notSupport"}',
    } as IsapiResponse);
    const { controller } = door({ gateway: fail(sdkError('NET_DVR_ControlGateway', 23)), isapi });
    await assert.rejects(controller.control(1, 'open'), /Door 1 open refused: notSupport/);
});
