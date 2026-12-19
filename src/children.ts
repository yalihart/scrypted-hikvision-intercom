/**
 * The doorbell's child devices (locks, door contacts, tamper alert): which exist,
 * reporting them to Scrypted, and creating their instances.
 *
 * Native ids follow the old plugin's scheme (<doorbell>-lock-<n>, <doorbell>-entry-<n>,
 * <doorbell>-alert) so the devices read the same way in the Scrypted UI.
 */

import sdk, { Device, ScryptedDeviceType } from '@scrypted/sdk';
import { HikvisionSdkEntrySensor } from './entry-sensor';
import { HikvisionSdkLock, type LockHost } from './lock';
import { DEFAULT_LOCK_COUNT, SettingKey, type ProvidedDevice } from './settings';
import { HikvisionSdkTamperAlert } from './tamper-alert';

const { deviceManager } = sdk;

/**
 * Caps the station door range to the configured lock count. A count of 0
 * keeps the range the station reported. Invalid bounds fall back to door 1.
 */
export function resolveDoorRange(
    doorMin: number,
    doorMax: number,
    lockCount = DEFAULT_LOCK_COUNT,
): { doorMin: number; doorMax: number } {
    const min = Number.isInteger(doorMin) && doorMin >= 1 ? doorMin : 1;
    const max = Number.isInteger(doorMax) && doorMax >= min ? doorMax : min;
    if (lockCount <= 0) return { doorMin: min, doorMax: max };
    return { doorMin: min, doorMax: Math.min(max, min + lockCount - 1) };
}

type Child = HikvisionSdkLock | HikvisionSdkEntrySensor | HikvisionSdkTamperAlert;

/** Builds the Device entries for the chosen child devices. */
export function childManifest(
    parentNativeId: string,
    parentName: string,
    provided: readonly ProvidedDevice[],
    doorMin: number,
    doorMax: number,
): Device[] {
    const devices: Device[] = [];
    for (let doorNo = doorMin; doorNo <= doorMax; doorNo++) {
        if (provided.includes('Locks')) {
            devices.push({
                providerNativeId: parentNativeId,
                nativeId: `${parentNativeId}-lock-${doorNo}`,
                name: `${parentName} (Door Lock ${doorNo})`,
                type: ScryptedDeviceType.Lock,
                interfaces: HikvisionSdkLock.deviceInterfaces,
            });
        }
        if (provided.includes('Contact Sensors')) {
            devices.push({
                providerNativeId: parentNativeId,
                nativeId: `${parentNativeId}-entry-${doorNo}`,
                name: `${parentName} (Contact Sensor ${doorNo})`,
                type: ScryptedDeviceType.Sensor,
                interfaces: HikvisionSdkEntrySensor.deviceInterfaces,
            });
        }
    }
    if (provided.includes('Tamper Alert')) {
        devices.push({
            providerNativeId: parentNativeId,
            nativeId: `${parentNativeId}-alert`,
            name: `${parentName} (Tamper Alert)`,
            type: ScryptedDeviceType.Switch,
            interfaces: HikvisionSdkTamperAlert.deviceInterfaces,
        });
    }
    return devices;
}

/** Door number from a child nativeId, for example 2 for "abc-lock-2". */
function doorNumber(nativeId: string): number {
    return parseInt(nativeId.split('-').pop() ?? '1', 10) || 1;
}

/** Creates and tracks the child devices of one doorbell. */
export class DeviceChildren {
    private readonly instances = new Map<string, Child>();

    constructor(
        private readonly parentNativeId: string,
        private readonly parentStorage: Storage,
        private readonly console: Pick<Console, 'info' | 'warn'>,
        private readonly lockHost: LockHost,
    ) {}

    /** Reports the current set of child devices to Scrypted. */
    async sync(provided: readonly ProvidedDevice[], doorMin: number, doorMax: number): Promise<void> {
        const parentName = deviceManager.getDeviceState(this.parentNativeId)?.name ?? 'Doorbell';
        const devices = childManifest(this.parentNativeId, parentName, provided, doorMin, doorMax);
        await deviceManager.onDevicesChanged({ providerNativeId: this.parentNativeId, devices });
    }

    /** Returns (creating if needed) the instance for a child nativeId. */
    get(nativeId: string): Child | undefined {
        const existing = this.instances.get(nativeId);
        if (existing) return existing;
        const child = this.create(nativeId);
        if (child) this.instances.set(nativeId, child);
        return child;
    }

    private create(nativeId: string): Child | undefined {
        if (nativeId.includes('-lock-')) {
            const lock = new HikvisionSdkLock(nativeId, this.lockHost, doorNumber(nativeId));
            lock.seedAutoRelockDelay(this.importedLockDelays()[String(lock.doorNo)]);
            return lock;
        }
        if (nativeId.includes('-entry-')) return new HikvisionSdkEntrySensor(nativeId, doorNumber(nativeId));
        if (nativeId.endsWith('-alert')) return new HikvisionSdkTamperAlert(nativeId);
        this.console.warn(`Unknown child device ${nativeId}`);
        return undefined;
    }

    private importedLockDelays(): Record<string, string> {
        try {
            return JSON.parse(this.parentStorage.getItem(SettingKey.ImportedLockDelays) || '{}');
        } catch {
            return {};
        }
    }

    /**
     * Only children Scrypted already knows are returned: an event for a door whose lock
     * was not chosen in "Provided devices" must not create a stray instance.
     */
    private existing(nativeId: string): Child | undefined {
        return deviceManager.getNativeIds().includes(nativeId) ? this.get(nativeId) : undefined;
    }

    /** The lock for a door, if that child exists. */
    lock(doorNo: number): HikvisionSdkLock | undefined {
        const child = this.existing(`${this.parentNativeId}-lock-${doorNo}`);
        return child instanceof HikvisionSdkLock ? child : undefined;
    }

    /** The contact sensor for a door, if that child exists. */
    entry(doorNo: number): HikvisionSdkEntrySensor | undefined {
        const child = this.existing(`${this.parentNativeId}-entry-${doorNo}`);
        return child instanceof HikvisionSdkEntrySensor ? child : undefined;
    }

    /** The tamper alert, if it exists. */
    tamper(): HikvisionSdkTamperAlert | undefined {
        const child = this.existing(`${this.parentNativeId}-alert`);
        return child instanceof HikvisionSdkTamperAlert ? child : undefined;
    }

    /** Forgets one child instance. */
    release(nativeId: string): void {
        const child = this.instances.get(nativeId);
        if (child instanceof HikvisionSdkLock) child.release();
        this.instances.delete(nativeId);
    }

    /** Forgets every child instance. */
    releaseAll(): void {
        for (const nativeId of [...this.instances.keys()]) this.release(nativeId);
    }
}
