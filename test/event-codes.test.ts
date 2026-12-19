import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    GENERIC_MOTION_DEVICE_NAME_KEY,
    GENERIC_MOTION_SETTING_KEY,
    HikvisionDoorbellEvent,
    classifyAcsEvent,
    describeAcsEvent,
    genericMotionSettings,
} from '../src/event-codes';
const on = { genericAsMotion: true, currentEvent: true, deviceName: 'OUTDOOR STATION' };

test('0,0 is unknown by default (setting off), like upstream', () => {
    assert.equal(classifyAcsEvent(0, 0), undefined);
    assert.equal(classifyAcsEvent(0, 0, { currentEvent: true, deviceName: 'OUTDOOR STATION' }), undefined);
});

test('0,0 maps to Motion when the setting is on and the push is current', () => {
    assert.equal(classifyAcsEvent(0, 0, on), HikvisionDoorbellEvent.Motion);
});

test('0,0 is not motion when the push is not marked currentEvent true', () => {
    assert.equal(classifyAcsEvent(0, 0, { ...on, currentEvent: false }), undefined);
    assert.equal(classifyAcsEvent(0, 0, { ...on, currentEvent: undefined }), undefined);
});

test('the optional device name filter matches case-insensitively and blank accepts any device', () => {
    assert.equal(
        classifyAcsEvent(0, 0, { ...on, genericDeviceName: 'outdoor station' }),
        HikvisionDoorbellEvent.Motion,
    );
    assert.equal(classifyAcsEvent(0, 0, { ...on, genericDeviceName: '  ' }), HikvisionDoorbellEvent.Motion);
    assert.equal(classifyAcsEvent(0, 0, { ...on, genericDeviceName: 'INDOOR STATION' }), undefined);
});

test('1,3 maps to Motion with the setting on or off', () => {
    assert.equal(classifyAcsEvent(1, 3), HikvisionDoorbellEvent.Motion);
    assert.equal(classifyAcsEvent(1, 3, on), HikvisionDoorbellEvent.Motion);
});

test('existing door and lock codes are unchanged', () => {
    assert.equal(classifyAcsEvent(5, 21), HikvisionDoorbellEvent.Unlock);
    assert.equal(classifyAcsEvent(5, 22), HikvisionDoorbellEvent.Lock);
    assert.equal(classifyAcsEvent(5, 25), HikvisionDoorbellEvent.DoorOpened);
    assert.equal(classifyAcsEvent(1, 1028), HikvisionDoorbellEvent.CaseTamperAlert);
});

test('unknown codes stay unknown, setting on or off', () => {
    for (const ctx of [{}, on]) {
        assert.equal(classifyAcsEvent(0, 1, ctx), undefined);
        assert.equal(classifyAcsEvent(1, 0, ctx), undefined);
        assert.equal(classifyAcsEvent(9, 9999, ctx), undefined);
    }
});

test('settings are read from doorbell storage; missing means off and any device', () => {
    const store = (m: Record<string, string>) => ({ getItem: (k: string) => m[k] ?? null });
    assert.deepEqual(genericMotionSettings(store({})), { genericAsMotion: false, genericDeviceName: '' });
    assert.deepEqual(genericMotionSettings(undefined), { genericAsMotion: false, genericDeviceName: '' });
    assert.deepEqual(
        genericMotionSettings(
            store({ [GENERIC_MOTION_SETTING_KEY]: 'true', [GENERIC_MOTION_DEVICE_NAME_KEY]: ' OUTDOOR STATION ' }),
        ),
        { genericAsMotion: true, genericDeviceName: 'OUTDOOR STATION' },
    );
    assert.equal(genericMotionSettings(store({ [GENERIC_MOTION_SETTING_KEY]: 'false' })).genericAsMotion, false);
});

test('with the setting off, 0,0 is logged as unknown with a hint to the setting', () => {
    const d = describeAcsEvent(0, 0, undefined, { currentEvent: true });
    assert.equal(d.event, undefined);
    assert.match(
        d.message,
        /^Unknown ACS event: major=0, minor=0\. .*turn on "Treat generic event \(0,0\) as motion" in this doorbell's Motion settings\.$/,
    );
});

test('with the setting on, 0,0 is described as Motion on door 1', () => {
    const d = describeAcsEvent(0, 0, undefined, on);
    assert.equal(d.event, HikvisionDoorbellEvent.Motion);
    assert.equal(d.doorNo, '1');
    assert.equal(d.message, 'ACS event: Motion (0,0) door=1');
});

test('with the setting on, a rejected 0,0 says why', () => {
    assert.equal(
        describeAcsEvent(0, 0, undefined, { ...on, currentEvent: false }).message,
        'Ignoring generic ACS event 0,0: it is not marked currentEvent',
    );
    assert.equal(
        describeAcsEvent(0, 0, undefined, { ...on, genericDeviceName: 'GATE' }).message,
        'Ignoring generic ACS event 0,0: it came from device "OUTDOOR STATION", not "GATE"',
    );
});

test('an unknown code is still logged as unknown and emits nothing', () => {
    const d = describeAcsEvent(3, 77);
    assert.equal(d.event, undefined);
    assert.equal(d.message, 'Unknown ACS event: major=3, minor=77');
});
