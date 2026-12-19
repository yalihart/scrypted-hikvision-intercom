import './helpers/scrypted';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { childManifest, resolveDoorRange } from '../src/children';

test('children follow the old plugin naming so the devices read the same', () => {
    const devices = childManifest('1c411c7b', 'Front Gate (SDK)', ['Locks', 'Contact Sensors', 'Tamper Alert'], 1, 2);
    assert.deepEqual(
        devices.map((d) => `${d.nativeId} | ${d.name}`),
        [
            '1c411c7b-lock-1 | Front Gate (SDK) (Door Lock 1)',
            '1c411c7b-entry-1 | Front Gate (SDK) (Contact Sensor 1)',
            '1c411c7b-lock-2 | Front Gate (SDK) (Door Lock 2)',
            '1c411c7b-entry-2 | Front Gate (SDK) (Contact Sensor 2)',
            '1c411c7b-alert | Front Gate (SDK) (Tamper Alert)',
        ],
    );
    assert.ok(devices.every((d) => d.providerNativeId === '1c411c7b'));
});

test('no provided devices means no children', () => {
    assert.deepEqual(childManifest('x', 'X', [], 1, 2), []);
});

test('resolveDoorRange keeps the station range when lock count is 0 and caps when set', () => {
    assert.deepEqual(resolveDoorRange(1, 2, 0), { doorMin: 1, doorMax: 2 });
    assert.deepEqual(resolveDoorRange(1, 2, 1), { doorMin: 1, doorMax: 1 });
    assert.deepEqual(resolveDoorRange(1, 2, 2), { doorMin: 1, doorMax: 2 });
    assert.deepEqual(resolveDoorRange(1, 2, 8), { doorMin: 1, doorMax: 2 });
    assert.deepEqual(resolveDoorRange(0, 0, 2), { doorMin: 1, doorMax: 1 });
});
