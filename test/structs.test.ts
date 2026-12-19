import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CONTROL_GATEWAY_SIZE,
    decodeAcsAlarm,
    decodeDeviceInfo,
    DEVICE_INFO_V40_SIZE,
    encodeControlGateway,
    encodeLoginInfo,
    encodeSetupAlarm,
    encodeVideoCallParam,
    encodeXmlConfigInput,
    encodeXmlConfigOutput,
    LOGIN_INFO_SIZE,
    readFixedString,
    SETUP_ALARM_SIZE,
    VIDEO_CALL_PARAM_SIZE,
    XML_CONFIG_SIZE,
} from '../src/sdk/structs';

test('login info puts address, port, user and password at the V40 offsets', () => {
    const buf = encodeLoginInfo({ address: '192.168.1.20', port: 8000, username: 'admin', password: 'not-a-real-pw' });
    assert.equal(buf.length, LOGIN_INFO_SIZE);
    assert.equal(readFixedString(buf, 0, 129), '192.168.1.20');
    assert.equal(buf.readUInt16LE(130), 8000);
    assert.equal(readFixedString(buf, 132, 64), 'admin');
    assert.equal(readFixedString(buf, 196, 64), 'not-a-real-pw');
});

test('over-long login fields are rejected instead of silently cut', () => {
    // A cut password would fail to log in and count towards the account lock-out.
    assert.throws(
        () => encodeLoginInfo({ address: 'a'.repeat(300), port: 1, username: 'u', password: 'p' }),
        /address is too long/,
    );
    assert.throws(
        () => encodeLoginInfo({ address: 'h', port: 1, username: 'u', password: 'p'.repeat(64) }),
        /too long/,
    );
});

test('device info reads the serial and talk channels', () => {
    const buf = Buffer.alloc(DEVICE_INFO_V40_SIZE);
    buf.write('DS-KV9503-WBE10020990101ENTEST0001', 0, 'latin1');
    buf[54] = 1;
    buf[67] = 1;
    const info = decodeDeviceInfo(buf);
    assert.equal(info.serialNumber, 'DS-KV9503-WBE10020990101ENTEST0001');
    assert.equal(info.audioChannels, 1);
    assert.equal(info.startTalkChannel, 1);
});

test('alarm setup asks for live events only (no backlog)', () => {
    const buf = encodeSetupAlarm();
    assert.equal(buf.length, SETUP_ALARM_SIZE);
    assert.equal(buf.readUInt32LE(0), SETUP_ALARM_SIZE);
});

test('control gateway carries the lock index and command', () => {
    const buf = encodeControlGateway(1, 1);
    assert.equal(buf.length, CONTROL_GATEWAY_SIZE);
    assert.equal(buf.readUInt32LE(0), CONTROL_GATEWAY_SIZE);
    assert.equal(buf[8], 1);
    assert.equal(buf.readInt16LE(10), 1);
    assert.equal(readFixedString(buf, 12, 32), 'scrypted');
});

test('video call param carries the command type', () => {
    const buf = encodeVideoCallParam(2);
    assert.equal(buf.length, VIDEO_CALL_PARAM_SIZE);
    assert.equal(buf.readUInt32LE(4), 2);
});

test('XML config structs are 72 bytes with sizes in place', () => {
    const input = encodeXmlConfigInput({
        requestAddress: 0x1000n,
        requestLength: 20,
        bodyAddress: 0n,
        bodyLength: 0,
        timeoutMs: 5000,
    });
    assert.equal(input.length, XML_CONFIG_SIZE);
    assert.equal(input.readUInt32LE(16), 20);
    const output = encodeXmlConfigOutput({
        outAddress: 0x2000n,
        outSize: 4096,
        statusAddress: 0x3000n,
        statusSize: 1024,
    });
    assert.equal(output.length, XML_CONFIG_SIZE);
    assert.equal(output.readUInt32LE(16), 4096);
});

test('ACS alarm header decodes major, minor and door', () => {
    const buf = Buffer.alloc(300);
    buf.writeUInt32LE(5, 4);
    buf.writeUInt32LE(0x15, 8);
    buf.writeUInt32LE(2026, 12);
    buf.writeUInt32LE(2, 240);
    const acs = decodeAcsAlarm(buf);
    assert.equal(acs.major, 5);
    assert.equal(acs.minor, 0x15);
    assert.equal(acs.time.year, 2026);
    assert.equal(acs.doorNo, 2);
});
