import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    describeImport,
    flattenSettings,
    listOldDoorbells,
    OLD_PLUGIN_ID,
    planImportFromDevice,
    planImportFromExport,
    type DeviceDirectory,
    type DeviceRef,
} from '../src/migration';

const exportJson = fs.readFileSync(path.join(__dirname, 'fixtures', 'old-plugin-export.json'), 'utf8');

test('an export imports host, login, motion, devices and lock delays', () => {
    const plan = planImportFromExport(exportJson);
    assert.equal(plan.name, 'Front Gate');
    assert.deepEqual(plan.doorbell, {
        username: 'admin',
        password: 'test-password',
        ip: '192.0.2.10',
        motionTimeout: '10',
        motionPings: '1',
        providedDevices: '["Locks","Contact Sensors"]',
        debug: 'false',
        ringSource: 'Alarm events + call status polling',
    });
    assert.deepEqual(plan.lockDelays, { '1': '6' });
});

test('SIP, HTTP, mixin and HomeKit settings are listed as not imported', () => {
    const plan = planImportFromExport(exportJson);
    const dropped = plan.dropped.join('\n');
    for (const key of [
        'sipMode',
        'httpPort',
        'prebuffer:enabledStreams',
        'snapshot:snapshotUrl',
        'homekit:standalone',
    ]) {
        assert.ok(dropped.includes(key), key);
    }
    assert.ok(!Object.keys(plan.doorbell).some((key) => key.startsWith('sip')));
});

test('the import summary lists keys, never values', () => {
    const summary = describeImport(planImportFromExport(exportJson));
    assert.match(summary, /password/);
    assert.ok(!summary.includes('test-password'));
    assert.ok(!summary.includes('192.0.2.10'));
});

test('an export without a doorbell, or with bad JSON, fails clearly', () => {
    assert.throws(() => planImportFromExport('{'), /not valid JSON/);
    assert.throws(() => planImportFromExport('{"devices":[]}'), /No Hikvision doorbell/);
});

test('flattenSettings drops keyless and empty settings', () => {
    assert.deepEqual(
        flattenSettings([
            { key: '', value: 'x' },
            { key: 'a', value: '' },
            { key: 'b', value: 3 },
        ]),
        { b: '3' },
    );
});

/** A read-only directory built from the export, as systemManager would show it. */
function directoryFromExport(): { directory: DeviceDirectory; reads: string[] } {
    const reads: string[] = [];
    const devices: DeviceRef[] = JSON.parse(exportJson).devices.map((d: Record<string, unknown>) => ({
        id: d.id,
        name: d.name,
        nativeId: d.nativeId ?? undefined,
        pluginId: d.pluginId,
        providerId: d.providerId,
        getSettings: d.settings
            ? async () => {
                  reads.push(String(d.id));
                  return d.settings;
              }
            : undefined,
    }));
    return {
        reads,
        directory: {
            listDeviceIds: () => devices.map((d) => d.id),
            getDevice: (id) => devices.find((d) => d.id === id),
        },
    };
}

test('old doorbells are listed without their lock children', () => {
    const { directory } = directoryFromExport();
    assert.deepEqual(
        listOldDoorbells(directory).map((d) => d.id),
        ['28'],
    );
});

test('importing from the old device only reads its settings', async () => {
    const { directory, reads } = directoryFromExport();
    const plan = await planImportFromDevice(directory, '28');
    assert.deepEqual(reads, ['28', '29']);
    assert.equal(plan.doorbell.ip, '192.0.2.10');
    assert.deepEqual(plan.lockDelays, { '1': '6' });
});

test('a device from another plugin is refused', async () => {
    const directory: DeviceDirectory = {
        listDeviceIds: () => ['5'],
        getDevice: () => ({ id: '5', nativeId: 'abc', pluginId: '@scrypted/hikvision' }),
    };
    await assert.rejects(planImportFromDevice(directory, '5'), new RegExp(`not a ${OLD_PLUGIN_ID}`));
});

test('S1: an import turns on call status polling for rings', () => {
    const plan = planImportFromExport(exportJson);
    assert.equal(plan.doorbell.ringSource, 'Alarm events + call status polling');
});
