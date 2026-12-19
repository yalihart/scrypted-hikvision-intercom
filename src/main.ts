/**
 * Plugin entry: the provider that owns the single SDK worker, lists doorbells, and
 * creates new ones (by hand or by importing an @vityevato/hikvision-doorbell device).
 *
 * The import only READS the old device through Scrypted's API; the old plugin and its
 * devices stay installed and untouched.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import sdk, {
    DeviceCreator,
    DeviceCreatorSettings,
    DeviceProvider,
    ScryptedDeviceBase,
    ScryptedDeviceType,
    ScryptedInterface,
    Setting,
    Settings,
    SettingValue,
} from '@scrypted/sdk';
import { HikvisionSdkDoorbell } from './doorbell';
import {
    describeImport,
    listOldDoorbells,
    planImportFromDevice,
    planImportFromExport,
    type DeviceDirectory,
    type ImportPlan,
} from './migration';
import { WorkerSdkHost } from './sdk/host';
import { SIGTERM_SHUTDOWN_MS, shutdownPlugin } from './shutdown';
import { RestartGuard } from './restart-guard';

const RESUME_RESTARTS_KEY = 'resumeRestarts';
import { findSdk, type SdkLookup } from './sdk/loader';
import { applyCreatedDeviceStorage, SettingKey } from './settings';

const { deviceManager, systemManager } = sdk;

const SDK_DIR_KEY = 'sdkDir';
const IMPORT_FROM_KEY = 'importFrom';
const EXPORT_PATH_KEY = 'exportPath';
const EXPORT_DEVICE_KEY = 'exportDeviceId';
const NO_IMPORT = 'Nothing (enter the settings by hand)';
const FROM_EXPORT = 'A settings export file';

/** Reads the old devices through systemManager (read-only). */
const systemDirectory: DeviceDirectory = {
    listDeviceIds: () => Object.keys(systemManager.getSystemState()),
    getDevice: (id) => {
        const device = systemManager.getDeviceById<Settings>(id);
        if (!device) return undefined;
        return {
            id,
            name: device.name,
            nativeId: device.nativeId,
            pluginId: device.pluginId,
            providerId: device.providerId,
            getSettings: device.interfaces?.includes(ScryptedInterface.Settings)
                ? () => device.getSettings()
                : undefined,
        };
    },
};

/** Path of the worker bundle: next to main.nodejs.js in the plugin zip. */
function workerScript(): string {
    const besideMain = path.join(__dirname, 'host-worker.nodejs.js');
    // Scrypted runs the plugin with cwd <unzipped>/fs, so the bundle is one level up.
    return fs.existsSync(besideMain) ? besideMain : path.join(process.cwd(), '..', 'host-worker.nodejs.js');
}

class HikvisionSdkProvider extends ScryptedDeviceBase implements DeviceProvider, DeviceCreator, Settings {
    private host: WorkerSdkHost | undefined;
    private lookup: SdkLookup;
    private sdkVersion: string | undefined;
    private readonly doorbells = new Map<string, HikvisionSdkDoorbell>();
    private readonly restartGuard: RestartGuard;

    constructor(nativeId?: string) {
        super(nativeId);
        this.restartGuard = new RestartGuard(this.storage);
        if (this.restartGuard.onPluginLoad()) {
            this.console.info('Plugin reloaded after automatic restarts were stopped; they are on again');
        }
        this.lookup = this.findSdk();
        this.host = this.createHost();
        for (const id of deviceManager.getNativeIds()) {
            // Children of doorbells are created by their doorbell; only doorbells live here.
            if (id && !id.includes('-')) void this.getDevice(id);
        }
        // Scrypted closes the plugin's RPC, sends SIGTERM, and SIGKILLs about 1 s later. Use
        // up to 800 ms of that to log out and run NET_DVR_Cleanup, then exit ourselves.
        process.once('SIGTERM', () => void this.shutdown(SIGTERM_SHUTDOWN_MS).finally(() => process.exit(0)));
    }

    /** Releases every doorbell and closes the SDK host (Logout + NET_DVR_Cleanup in the worker). */
    async shutdown(deadlineMs?: number): Promise<void> {
        const host = this.host;
        this.host = undefined;
        const doorbells = [...this.doorbells.values()];
        this.doorbells.clear();
        await shutdownPlugin(doorbells, host, this.console, deadlineMs);
    }

    private findSdk(): SdkLookup {
        return findSdk({
            settingDir: this.storage.getItem(SDK_DIR_KEY) ?? undefined,
            env: process.env,
            // Scrypted's cwd is the plugin's fs/ folder, where the bundled SDK lives.
            bundledRoot: path.join(process.cwd(), 'vendor', 'hcnetsdk'),
        });
    }

    private createHost(): WorkerSdkHost | undefined {
        if (!this.lookup.found) {
            this.console.error(`HCNetSDK not available: ${this.lookup.reason}`);
            for (const line of this.lookup.rejected) this.console.warn(`  ${line}`);
            return undefined;
        }
        const { dir, source } = this.lookup.location;
        this.console.info(`Using HCNetSDK from ${dir} (${source})`);
        const host = new WorkerSdkHost(
            { sdkDir: dir, koffiPath: require.resolve('koffi') },
            {
                createWorker: (config) => new Worker(workerScript(), { workerData: config }),
                console: this.console,
                // A wedged or dead SDK cannot be re-initialised safely in-process: restart the plugin.
                onFatal: (reason) => this.onSdkFatal(reason),
            },
        );
        void host.ensureStarted().then((started) => {
            if (started.ok) this.sdkVersion = started.value.version;
            else this.console.error(`SDK worker failed to start: ${started.error.detail ?? started.error.name}`);
        });
        return host;
    }

    /** S4/R2: restart the plugin after an SDK failure, unless that keeps happening. */
    private onSdkFatal(reason: string): void {
        const decision = this.restartGuard.recordFatal();
        if (decision.restart) {
            this.console.error(
                `Requesting a plugin restart because the SDK failed (${decision.count} recently): ${reason}`,
            );
            void deviceManager.requestRestart();
            return;
        }
        this.console.error(`HCNetSDK FAILURE ${decision.count} within 10 minutes: ${reason}`);
        this.console.error(this.restartGuard.status()!);
        void this.onDeviceEvent(ScryptedInterface.Settings, undefined);
        for (const doorbell of this.doorbells.values())
            void doorbell.onDeviceEvent(ScryptedInterface.Settings, undefined);
    }

    private sdkStatus(): string {
        const stopped = this.restartGuard.status();
        if (stopped) return stopped;
        if (!this.lookup.found) return `Not available: ${this.lookup.reason}`;
        const version = this.sdkVersion ? `HCNetSDK ${this.sdkVersion}` : 'HCNetSDK (starting)';
        return `${version} from ${this.lookup.location.dir} (${this.lookup.location.source})`;
    }

    // --- Provider settings ----------------------------------------------------------------

    async getSettings(): Promise<Setting[]> {
        return [
            { key: 'sdkStatus', title: 'SDK', value: this.sdkStatus(), readonly: true },
            ...(this.restartGuard.suspended
                ? [
                      {
                          key: RESUME_RESTARTS_KEY,
                          title: 'Resume automatic restarts',
                          description: 'Clears the failure count and restarts the plugin.',
                          type: 'button' as const,
                      },
                  ]
                : []),
            {
                key: SDK_DIR_KEY,
                title: 'SDK folder (optional)',
                description:
                    'Use a HCNetSDK you downloaded yourself instead of the bundled one. The folder must hold libhcnetsdk.so and HCNetSDKCom/. Leave blank for the bundled SDK.',
                placeholder: '/server/volume/hcnetsdk',
                value: this.storage.getItem(SDK_DIR_KEY) ?? '',
            },
        ];
    }

    async putSetting(key: string, value: SettingValue): Promise<void> {
        if (key === RESUME_RESTARTS_KEY) {
            this.restartGuard.reset();
            this.console.info('Automatic restarts resumed by the user; restarting the plugin');
            await this.shutdown();
            await deviceManager.requestRestart();
            return;
        }
        if (key !== SDK_DIR_KEY) return;
        this.storage.setItem(SDK_DIR_KEY, String(value ?? '').trim());
        // A new SDK means a new worker, so every doorbell has to reconnect: restart the plugin.
        this.console.info('SDK folder changed; restarting the plugin to load it');
        await this.shutdown();
        await deviceManager.requestRestart();
    }

    // --- Creating doorbells -------------------------------------------------------------

    async getCreateDeviceSettings(): Promise<Setting[]> {
        const old = listOldDoorbells(systemDirectory).map((d) => `${d.id}: ${d.name ?? d.nativeId}`);
        return [
            {
                key: IMPORT_FROM_KEY,
                title: 'Import settings from',
                description:
                    'Copies host, login, lock and other settings from an @vityevato/hikvision-doorbell device. The old device is only read, never changed.',
                choices: [NO_IMPORT, ...old, FROM_EXPORT],
                value: old[0] ?? NO_IMPORT,
            },
            {
                key: EXPORT_PATH_KEY,
                title: 'Settings export file',
                description: 'Only for "A settings export file": path of the JSON export inside the Scrypted server.',
            },
            {
                key: EXPORT_DEVICE_KEY,
                title: 'Doorbell id in the export',
                description: 'Only needed when the export holds several doorbells.',
            },
            { key: 'name', title: 'Name', description: 'Defaults to "<old name> (SDK)" when importing.' },
            { key: SettingKey.Ip, title: 'IP address', description: 'Not needed when importing.' },
            { key: SettingKey.Username, title: 'Username', value: 'admin' },
            { key: SettingKey.Password, title: 'Password', type: 'password' },
        ];
    }

    async createDevice(settings: DeviceCreatorSettings): Promise<string> {
        const plan = await this.planFromCreateSettings(settings);
        const name = String(settings.name || '').trim() || (plan ? `${plan.name} (SDK)` : 'Hikvision Doorbell (SDK)');
        const values: Record<string, string> = plan
            ? { ...plan.doorbell, [SettingKey.ImportedLockDelays]: JSON.stringify(plan.lockDelays) }
            : {
                  [SettingKey.Ip]: String(settings[SettingKey.Ip] ?? '').trim(),
                  [SettingKey.Username]: String(settings[SettingKey.Username] ?? 'admin'),
                  [SettingKey.Password]: String(settings[SettingKey.Password] ?? ''),
              };
        if (!values[SettingKey.Ip]) throw new Error('An IP address is needed (or choose a device to import)');

        const nativeId = Math.random().toString(16).slice(2, 10);
        await deviceManager.onDeviceDiscovered({
            nativeId,
            name,
            type: ScryptedDeviceType.Doorbell,
            interfaces: HikvisionSdkDoorbell.deviceInterfaces,
        });
        // Tear down any instance created during onDeviceDiscovered before writing
        // settings, so a constructor cannot classify the device mid-write.
        await this.doorbells.get(nativeId)?.release();
        this.doorbells.delete(nativeId);
        const storage = deviceManager.getDeviceStorage(nativeId);
        applyCreatedDeviceStorage(storage, values, Boolean(plan));
        await this.getDevice(nativeId);

        if (plan) this.console.info(describeImport(plan));
        return nativeId;
    }

    private async planFromCreateSettings(settings: DeviceCreatorSettings): Promise<ImportPlan | undefined> {
        const from = String(settings[IMPORT_FROM_KEY] ?? NO_IMPORT);
        if (from === NO_IMPORT) return undefined;
        if (from === FROM_EXPORT) {
            const file = String(settings[EXPORT_PATH_KEY] ?? '').trim();
            if (!file) throw new Error('Enter the path of the settings export file');
            const deviceId = String(settings[EXPORT_DEVICE_KEY] ?? '').trim() || undefined;
            return planImportFromExport(await fs.promises.readFile(file, 'utf8'), deviceId);
        }
        return planImportFromDevice(systemDirectory, from.split(':')[0]);
    }

    // --- DeviceProvider ----------------------------------------------------------------

    async getDevice(nativeId: string): Promise<HikvisionSdkDoorbell> {
        let doorbell = this.doorbells.get(nativeId);
        if (!doorbell) {
            doorbell = new HikvisionSdkDoorbell(nativeId, { host: this.host, sdkStatus: () => this.sdkStatus() });
            this.doorbells.set(nativeId, doorbell);
        }
        return doorbell;
    }

    async releaseDevice(_id: string, nativeId: string): Promise<void> {
        await this.doorbells.get(nativeId)?.release();
        this.doorbells.delete(nativeId);
    }
}

export default HikvisionSdkProvider;
