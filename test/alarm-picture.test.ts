import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { intercomEventPictureLength, intercomEventPicturePointer, isJpeg } from '../src/sdk/alarm-picture';

const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/alarms-kv9503.json'), 'utf8'))
    .alarms as Array<{
    name: string;
    length: number;
    hex: string;
}>;

function payload(name: string): Uint8Array {
    const fixture = fixtures.find((f) => f.name.includes(name))!;
    const bytes = Buffer.alloc(fixture.length);
    Buffer.from(fixture.hex, 'hex').copy(bytes);
    return bytes;
}

test('the recorded unlock log advertises a picture length and a pImage pointer at offsets 84/88', () => {
    const bytes = payload('unlock log');
    const length = intercomEventPictureLength(bytes);
    assert.equal(length, 59905);
    assert.ok(intercomEventPicturePointer(bytes) !== 0n);
    assert.equal(isJpeg(bytes), false); // the JPEG itself is behind the pointer, not inline
});

test('magnetic door status has no picture', () => {
    const bytes = payload('magnetic door');
    assert.equal(intercomEventPictureLength(bytes), 0);
    assert.equal(intercomEventPicturePointer(bytes), 0n);
});

test('isJpeg recognises a SOI', () => {
    assert.equal(isJpeg(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)), true);
    assert.equal(isJpeg(Uint8Array.of(0x00, 0x01)), false);
});
