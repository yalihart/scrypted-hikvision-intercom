import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    g711FrameBytes,
    parseSipCodec,
    parseSipPtimeMs,
    silenceByte,
    staticPayloadType,
} from '../../src/sip/media-options';

test('parseSipPtimeMs accepts 10/20/30/40 and rejects the rest', () => {
    assert.equal(parseSipPtimeMs(null), 20);
    assert.equal(parseSipPtimeMs('20'), 20);
    assert.equal(parseSipPtimeMs(10), 10);
    assert.equal(parseSipPtimeMs('30'), 30);
    assert.equal(parseSipPtimeMs('40'), 40);
    assert.equal(parseSipPtimeMs('15'), 20);
    assert.equal(parseSipPtimeMs('0'), 20);
});

test('parseSipCodec accepts PCMU/PCMA and falls back to PCMU', () => {
    assert.equal(parseSipCodec(null), 'PCMU');
    assert.equal(parseSipCodec('pcma'), 'PCMA');
    assert.equal(parseSipCodec('OPUS'), 'PCMU');
});

test('G.711 frame size and silence match the codec and ptime', () => {
    assert.equal(g711FrameBytes(20), 160);
    assert.equal(g711FrameBytes(40), 320);
    assert.equal(silenceByte('PCMU'), 0xff);
    assert.equal(silenceByte('pcma'), 0xd5);
    assert.equal(staticPayloadType('PCMU'), 0);
    assert.equal(staticPayloadType('PCMA'), 8);
});
