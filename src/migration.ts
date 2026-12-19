/**
 * Import settings from the @vityevato/hikvision-doorbell plugin ("keep a copy of the
 * old and transfer it to the new").
 *
 * The old plugin and its devices are only ever read: we call getSettings() on its
 * doorbell and lock devices through Scrypted's systemManager, or parse a settings
 * export file. Nothing is written to the old plugin, so it stays installed as a
 * working backup. The new doorbell is a new Scrypted device, so HomeKit sees a new
 * accessory that must be paired once.
 *
 * Values are never logged; reports list setting keys only.
 */

import type { Setting, SettingValue } from '@scrypted/sdk';
import { AUTO_RELOCK_SETTING_KEY } from './auto-relock';
import { RING_SOURCE_POLL, SettingKey } from './settings';

export const OLD_PLUGIN_ID = '@vityevato/hikvision-doorbell';

/** Old doorbell keys copied as-is, because both plugins use the same name and meaning. */
const COPIED_KEYS: readonly string[] = [
    SettingKey.Ip,
    SettingKey.Username,
    SettingKey.Password,
    SettingKey.RtspPort,
    SettingKey.Channel,
    SettingKey.MotionTimeout,
    SettingKey.MotionPings,
    SettingKey.GenericMotion,
    SettingKey.GenericMotionDevice,
    SettingKey.ReleaseCallByState,
    SettingKey.ProvidedDevices,
    SettingKey.Debug,
];

/** Old keys we know about and deliberately do not import, with the reason. */
const DROPPED_PREFIXES: ReadonlyArray<[prefix: string, reason: string]> = [
    ['sip', 'SIP is not part of the SDK plugin'],
    ['twoWay', 'ISAPI talk workarounds are not needed with SDK talk'],
    ['httpPort', 'snapshots now come over the SDK'],
    ['prebuffer:', 'mixin setting; configure it again on the new device'],
    ['snapshot:', 'mixin setting; configure it again on the new device'],
    ['homekit:', 'HomeKit pairing is per device; pair the new device once'],
];

/** The flat settings of one old device, as key → stored string. */
export type FlatSettings = Record<string, string>;

/** Everything needed to create the new doorbell. */
export interface ImportPlan {
    name: string;
    doorbell: FlatSettings;
    /** Door number → auto re-lock delay as the old lock stored it. */
    lockDelays: Record<string, string>;
    imported: string[];
    dropped: string[];
}

/** Converts a Setting value (string, number, boolean or list) to the stored string form. */
export function settingValueToString(key: string, value: SettingValue | undefined): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (key === SettingKey.ProvidedDevices) {
        const list = Array.isArray(value)
            ? value
            : String(value)
                  .split(/\s*,\s*/)
                  .filter(Boolean);
        return JSON.stringify(list);
    }
    if (Array.isArray(value)) return JSON.stringify(value);
    return String(value);
}

/** Flattens a getSettings() result into key → string, keeping only settings that have a value. */
export function flattenSettings(settings: ReadonlyArray<Pick<Setting, 'key' | 'value'>>): FlatSettings {
    const flat: FlatSettings = {};
    for (const setting of settings) {
        if (!setting.key) continue;
        const value = settingValueToString(setting.key, setting.value);
        if (value !== undefined && value !== '') flat[setting.key] = value;
    }
    return flat;
}

/** Door number of an old lock nativeId such as "1c411c7b-lock-2". */
export function lockDoorNumber(nativeId: string | undefined): string | undefined {
    return nativeId?.match(/-lock-(\d+)$/)?.[1];
}

/** Builds the import plan from the old doorbell's settings and its locks' settings. */
export function planImport(
    name: string,
    oldDoorbell: FlatSettings,
    oldLocks: ReadonlyArray<{ nativeId?: string; settings: FlatSettings }>,
): ImportPlan {
    const doorbell: FlatSettings = {};
    const imported: string[] = [];
    const dropped: string[] = [];

    for (const [key, value] of Object.entries(oldDoorbell)) {
        if (COPIED_KEYS.includes(key)) {
            doorbell[key] = value;
            imported.push(key);
            continue;
        }
        const drop = DROPPED_PREFIXES.find(([prefix]) => key.startsWith(prefix));
        if (drop) dropped.push(`${key} (${drop[1]})`);
    }

    // The old plugin detected rings over ISAPI; keep rings working by polling call status too.
    doorbell[SettingKey.RingSource] = RING_SOURCE_POLL;
    imported.push(`${SettingKey.RingSource} (set to call status polling)`);

    const lockDelays: Record<string, string> = {};
    for (const lock of oldLocks) {
        const doorNo = lockDoorNumber(lock.nativeId);
        const delay = lock.settings[AUTO_RELOCK_SETTING_KEY];
        if (doorNo && delay !== undefined) {
            lockDelays[doorNo] = delay;
            imported.push(`lock ${doorNo}: ${AUTO_RELOCK_SETTING_KEY}`);
        }
    }
    return { name, doorbell, lockDelays, imported, dropped };
}

/** Minimal view of a device from systemManager. */
export interface DeviceRef {
    id: string;
    name?: string;
    nativeId?: string;
    pluginId: string;
    providerId?: string;
    getSettings?: () => Promise<Setting[]>;
}

/** The parts of systemManager the import reads. */
export interface DeviceDirectory {
    listDeviceIds(): string[];
    getDevice(id: string): DeviceRef | undefined;
}

/** True for an old doorbell (not one of its lock, sensor or alert children). */
function isOldDoorbell(device: DeviceRef): boolean {
    return device.pluginId === OLD_PLUGIN_ID && !!device.nativeId && !device.nativeId.includes('-');
}

/** Lists old doorbells that can be imported. */
export function listOldDoorbells(directory: DeviceDirectory): DeviceRef[] {
    return directory
        .listDeviceIds()
        .map((id) => directory.getDevice(id))
        .filter((device): device is DeviceRef => !!device && isOldDoorbell(device));
}

/** Reads an old doorbell and its locks (read-only) and plans the import. */
export async function planImportFromDevice(directory: DeviceDirectory, id: string): Promise<ImportPlan> {
    const doorbell = directory.getDevice(id);
    if (!doorbell || !isOldDoorbell(doorbell)) throw new Error(`Device ${id} is not a ${OLD_PLUGIN_ID} doorbell`);
    if (!doorbell.getSettings) throw new Error(`Device ${id} has no settings to import`);
    const settings = flattenSettings(await doorbell.getSettings());

    const locks: Array<{ nativeId?: string; settings: FlatSettings }> = [];
    for (const childId of directory.listDeviceIds()) {
        const child = directory.getDevice(childId);
        if (!child || child.providerId !== id || !lockDoorNumber(child.nativeId) || !child.getSettings) continue;
        locks.push({ nativeId: child.nativeId, settings: flattenSettings(await child.getSettings()) });
    }
    return planImport(doorbell.name ?? 'Hikvision Doorbell', settings, locks);
}

interface ExportedDevice {
    id?: string;
    name?: string;
    nativeId?: string;
    providerId?: string;
    pluginId?: string;
    settings?: Array<Pick<Setting, 'key' | 'value'>> | null;
}

/**
 * Plans an import from a settings export: the JSON written by scrypted-ops
 * export-config ({ devices: [{ id, name, nativeId, providerId, settings: [...] }] }).
 * If the file holds several old doorbells, doorbellId picks one.
 */
export function planImportFromExport(json: string, doorbellId?: string): ImportPlan {
    let parsed: { devices?: ExportedDevice[] };
    try {
        parsed = JSON.parse(json);
    } catch {
        throw new Error('The settings export is not valid JSON');
    }
    const devices = parsed.devices ?? [];
    const doorbells = devices.filter(
        (d) => (!d.pluginId || d.pluginId === OLD_PLUGIN_ID) && !!d.nativeId && !d.nativeId.includes('-') && d.settings,
    );
    const doorbell = doorbellId ? doorbells.find((d) => d.id === doorbellId) : doorbells[0];
    if (!doorbell?.settings) throw new Error('No Hikvision doorbell with settings found in the export');
    if (!doorbellId && doorbells.length > 1) {
        throw new Error(
            `The export has ${doorbells.length} doorbells; choose one by id (${doorbells.map((d) => d.id).join(', ')})`,
        );
    }
    const locks = devices
        .filter((d) => d.providerId === doorbell.id && lockDoorNumber(d.nativeId))
        .map((d) => ({ nativeId: d.nativeId, settings: flattenSettings(d.settings ?? []) }));
    return planImport(doorbell.name ?? 'Hikvision Doorbell', flattenSettings(doorbell.settings), locks);
}

/** One console/UI line summarising an import (keys only, never values). */
export function describeImport(plan: ImportPlan): string {
    const imported = plan.imported.length ? plan.imported.join(', ') : 'nothing';
    const dropped = plan.dropped.length ? ` Not imported: ${plan.dropped.join('; ')}.` : '';
    return `Imported from "${plan.name}": ${imported}.${dropped}`;
}
