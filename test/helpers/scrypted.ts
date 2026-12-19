/**
 * Minimal stand-ins for the globals Scrypted gives a plugin (deviceManager and friends).
 * Import this BEFORE anything that imports @scrypted/sdk: the SDK reads the globals once,
 * when it is first loaded.
 */

/** In-memory Storage. */
export class MemoryStorage {
    private readonly map = new Map<string, string>();
    get length() {
        return this.map.size;
    }
    clear() {
        this.map.clear();
    }
    getItem(key: string) {
        return this.map.has(key) ? this.map.get(key)! : null;
    }
    key(index: number) {
        return [...this.map.keys()][index] ?? null;
    }
    removeItem(key: string) {
        this.map.delete(key);
    }
    setItem(key: string, value: string) {
        this.map.set(key, String(value));
    }
}

const storages = new Map<string, MemoryStorage>();
const states = new Map<string, Record<string, unknown>>();
export const consoleLines: string[] = [];
/** One entry per deviceManager.requestRestart() call. */
export const restartRequests: string[] = [];
export const deviceEvents: Array<{ nativeId?: string; iface: string; data: unknown }> = [];

const deviceConsole = {
    log: (...a: unknown[]) => consoleLines.push(`log ${a.join(' ')}`),
    info: (...a: unknown[]) => consoleLines.push(`info ${a.join(' ')}`),
    warn: (...a: unknown[]) => consoleLines.push(`warn ${a.join(' ')}`),
    error: (...a: unknown[]) => consoleLines.push(`error ${a.join(' ')}`),
    debug: (...a: unknown[]) => consoleLines.push(`debug ${a.join(' ')}`),
};

/** Storage for a nativeId (created on first use). */
export function storageFor(nativeId: string): MemoryStorage {
    if (!storages.has(nativeId)) {
        const storage = new MemoryStorage();
        // Device unit tests do not start the LAN HTTP listener (enabled by default in production).
        storage.setItem('localApiEnabled', 'false');
        storages.set(nativeId, storage);
    }
    return storages.get(nativeId)!;
}

const g = globalThis as Record<string, unknown>;
g.deviceManager = {
    getDeviceStorage: (nativeId: string) => storageFor(nativeId ?? ''),
    getDeviceState: (nativeId: string) => {
        if (!states.has(nativeId)) states.set(nativeId, {});
        return states.get(nativeId);
    },
    getDeviceConsole: () => deviceConsole,
    getDeviceLogger: () => ({}),
    getMixinConsole: () => deviceConsole,
    onDeviceEvent: async (nativeId: string, iface: string, data: unknown) => {
        deviceEvents.push({ nativeId, iface, data });
    },
    getNativeIds: () => [...storages.keys()],
    onDevicesChanged: async () => {},
    requestRestart: async () => void restartRequests.push('restart'),
};
g.endpointManager = {};
g.mediaManager = {};
g.systemManager = {};
g.pluginHostAPI = {};
