/**
 * Integration test against a real doorbell. READ-ONLY: it logs in, reads device info,
 * call status, door capabilities and the talk encoding, listens to alarms for a while,
 * then logs out. It never opens a door, sends a call signal, talks, reboots or writes
 * configuration.
 *
 * Environment (credentials come from the environment only and are never printed):
 *   HIK_HOST      doorbell address (required)
 *   HIK_USER      username (default admin)
 *   HIK_PW        password (required)
 *   HIK_PORT      SDK port (default 8000)
 *   HIKSDK_PATH   SDK folder (default: the bundled one for this platform)
 *   ITEST_WORKER  worker bundle (default out/host-worker.nodejs.js)
 *   ITEST_LISTEN_S  seconds to listen for alarms (default 15)
 *
 * Run: npm run build && npm run itest
 */

import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { decodeAlarm, ReplayGuard } from '../src/events';
import { DEVICE_TIME_REQUEST, IsapiTunnel, parseLocalTime } from '../src/isapi-tunnel';
import { describeError, type Result } from '../src/sdk/errors';
import { WorkerSdkHost } from '../src/sdk/host';
import { findSdk } from '../src/sdk/loader';
import { DeviceSession } from '../src/session';

const root = path.resolve(__dirname, '..');
const t0 = Date.now();
const log = (message: string) => console.log(`[+${String(Date.now() - t0).padStart(5)} ms] ${message}`);

function required(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
}

function show<T>(label: string, result: Result<T>, format: (value: T) => string = (v) => JSON.stringify(v)): void {
    log(result.ok ? `${label}: ${format(result.value)}` : `${label}: ${describeError(result.error)}`);
}

async function main(): Promise<void> {
    const address = required('HIK_HOST');
    const password = required('HIK_PW');
    const username = process.env.HIK_USER || 'admin';
    const port = Number(process.env.HIK_PORT || 8000);
    const listenSeconds = Number(process.env.ITEST_LISTEN_S || 15);

    const lookup = findSdk({ env: process.env, bundledRoot: path.join(root, 'fs', 'vendor', 'hcnetsdk') });
    if (!lookup.found) throw new Error(`SDK not found: ${lookup.reason}; ${lookup.rejected.join('; ')}`);
    log(`SDK folder: ${lookup.location.dir} (${lookup.location.source})`);

    const workerScript = process.env.ITEST_WORKER || path.join(root, 'out', 'host-worker.nodejs.js');
    const host = new WorkerSdkHost(
        { sdkDir: lookup.location.dir, koffiPath: require.resolve('koffi') },
        { createWorker: (config) => new Worker(workerScript, { workerData: config }), console },
    );

    // Event-loop lag: proves the SDK work stays off the main thread.
    let maxLag = 0;
    let last = Date.now();
    const lagTimer = setInterval(() => {
        const now = Date.now();
        maxLag = Math.max(maxLag, now - last - 50);
        last = now;
    }, 50);

    show('SDK version', await host.version(), (v) => v);
    let localTime: string | undefined;
    const session = new DeviceSession(host, { address, port, username, password }, console, {
        // Same order as the plugin: read the clock before arming, open the window once armed.
        beforeArm: async (userId) => {
            const response = await host.isapi(userId, DEVICE_TIME_REQUEST);
            localTime = response.ok ? parseLocalTime(response.value.body) : undefined;
            guard.setDeviceClock(localTime);
        },
        afterArm: () => guard.open(),
    });
    const guard = new ReplayGuard();
    let alarms = 0;
    session.onAlarm((alarm) => {
        alarms++;
        const decoded = decodeAlarm(alarm.command, alarm.bytes);
        log(
            `alarm 0x${alarm.command.toString(16)}: ${decoded.description}${decoded.event ? ` -> ${decoded.event.kind}` : ''}`,
        );
    });

    const login = await session.withUser(async (userId) => ({ ok: true as const, value: userId }));
    show('login + arm', login, (userId) => `userId ${userId}, serial ${session.status.device?.serialNumber}`);
    if (!login.ok) {
        await host.close();
        process.exitCode = 1;
        return;
    }

    const tunnel = new IsapiTunnel({ request: (request) => session.withUser((userId) => host.isapi(userId, request)) });
    show('deviceInfo (ISAPI over SDK)', await tunnel.deviceInfo(), (i) => `${i.model} ${i.firmwareVersion}`);
    log(`device clock: ${localTime} (host ${new Date().toISOString()})`);
    log(`callStatus: ${await tunnel.callStatus()}`);
    log(`door capabilities: ${JSON.stringify(await tunnel.doorCapabilities())}`);
    show('talk encoding', await session.withUser((userId) => host.getAudioEncoding(userId)), (e) => `type ${e}`);

    log(`listening for alarms for ${listenSeconds} s (no actions are sent)`);
    await new Promise((resolve) => setTimeout(resolve, listenSeconds * 1000));

    await session.stop();
    log('disarmed and logged out');
    await host.close();
    clearInterval(lagTimer);
    log(`done: ${alarms} alarm(s), max main-thread lag ${maxLag} ms`);
}

main().catch((error) => {
    console.error(`itest failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
});
