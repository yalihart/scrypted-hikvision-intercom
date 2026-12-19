/**
 * Measures how long a synchronous HCNetSDK call blocks the SDK worker's event loop, and what
 * that does to the voice pacer (10 ms tick, 5-frame catch-up, stalls over 200 ms skipped). No doorbell is contacted:
 * logins go to 127.0.0.1:1 (refused) and 192.0.2.1 (TEST-NET-1, unreachable).
 *
 *   HIKSDK_PATH=fs/vendor/hcnetsdk/linux-x64 npx tsx scripts/measure-stall.ts
 */
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const koffi = require('koffi');
import { declareCallbacks, loadBindings } from '../src/sdk/bindings';
import { InitCfg, VOICE_FRAME_MS } from '../src/sdk/constants';
import { DEVICE_INFO_V40_SIZE, encodeLoginInfo } from '../src/sdk/structs';
import { framesDue, framesToSkip } from '../src/talk';

const dir = path.resolve(process.env.HIKSDK_PATH ?? 'fs/vendor/hcnetsdk/linux-x64');
declareCallbacks(koffi);
const sdk = loadBindings(koffi, path.join(dir, 'libhcnetsdk.so'));
const sdkPath = Buffer.alloc(384);
sdkPath.write(dir + path.sep, 'utf8');
sdk.SetSDKInitCfg(InitCfg.SdkPath, sdkPath);
sdk.SetSDKInitCfg(InitCfg.LibcryptoPath, Buffer.from(path.join(dir, 'libcrypto.so') + '\0'));
sdk.SetSDKInitCfg(InitCfg.LibsslPath, Buffer.from(path.join(dir, 'libssl.so') + '\0'));
if (!sdk.Init()) throw new Error(`NET_DVR_Init failed: ${sdk.GetLastError()}`);
sdk.SetConnectTime(5000, 1); // same as the plugin

/** Runs the pacer's tick loop around one blocking call and reports the damage. */
async function measure(label: string, call: () => number) {
    const start = performance.now();
    let sent = 0;
    let maxBehind = 0;
    let lastTick = start;
    let maxGap = 0;
    let skipped = 0;
    const timer = setInterval(() => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - lastTick);
        lastTick = now;
        const expected = Math.floor((now - start) / VOICE_FRAME_MS);
        maxBehind = Math.max(maxBehind, expected - sent);
        const skip = framesToSkip(start, now, sent);
        skipped += skip;
        sent += skip + framesDue(start, now, sent + skip);
    }, 10);
    await new Promise((r) => setTimeout(r, 200));
    const t0 = performance.now();
    const result = call();
    const blockedMs = performance.now() - t0;
    const t1 = performance.now();
    let caughtUpMs = NaN;
    while (performance.now() - t1 < 3000) {
        await new Promise((r) => setTimeout(r, 5));
        const expected = Math.floor((performance.now() - start) / VOICE_FRAME_MS);
        if (expected - sent <= 1) {
            caughtUpMs = performance.now() - t1;
            break;
        }
    }
    clearInterval(timer);
    console.log(
        `${label}: returned ${result} (error ${sdk.GetLastError()}), event loop blocked ${blockedMs.toFixed(0)} ms, ` +
            `longest tick gap ${maxGap.toFixed(0)} ms, up to ${maxBehind} frames (${maxBehind * VOICE_FRAME_MS} ms) behind, ` +
            `${skipped} frames skipped, back on the clock ${caughtUpMs.toFixed(0)} ms after the call`,
    );
}

function login(address: string) {
    const info = encodeLoginInfo({ address, port: address === '127.0.0.1' ? 1 : 8000, username: 'x', password: 'x' });
    const id = sdk.Login_V40(info, Buffer.alloc(DEVICE_INFO_V40_SIZE));
    if (id >= 0) sdk.Logout(id);
    return id;
}

void (async () => {
    // Stand-ins for a call-status poll during talk (busy wait = a synchronous SDK call):
    // 9 ms and 47 ms are the fastest/slowest ISAPI reads measured on the Pi (docs/SPIKE.md),
    // 800 ms is the talk-time poll timeout (an unresponsive doorbell).
    for (const ms of [9, 47, 800]) {
        await measure(`simulated ${ms} ms poll`, () => {
            const end = performance.now() + ms;
            while (performance.now() < end);
            return 0;
        });
    }
    await measure('Login_V40 to 127.0.0.1:1 (refused)', () => login('127.0.0.1'));
    await measure('Login_V40 to 192.0.2.1:8000 (unreachable)', () => login('192.0.2.1'));
    sdk.Cleanup();
})();
