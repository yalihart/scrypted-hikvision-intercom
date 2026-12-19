import { consoleLines, restartRequests } from './helpers/scrypted';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Setting } from '@scrypted/sdk';
import HikvisionSdkProvider from '../src/main';

/** Simulates the SDK host's onFatal callback (a private method of the provider). */
const fatal = (provider: HikvisionSdkProvider, reason: string) =>
    (provider as unknown as { onSdkFatal(reason: string): void }).onSdkFatal(reason);

const sdkStatus = (settings: Setting[]) => String(settings.find((s) => s.key === 'sdkStatus')?.value);

test('R2: the provider restarts after SDK failures, stops after 3 in 10 minutes, and resumes on the button or a reload', async () => {
    process.env.HIKSDK_PATH = '/nonexistent'; // no SDK in tests: the provider has no host
    const provider = new HikvisionSdkProvider();
    fatal(provider, 'call timed out');
    fatal(provider, 'call timed out');
    assert.equal(restartRequests.length, 2);
    fatal(provider, 'call timed out');
    assert.equal(restartRequests.length, 2, 'the third failure does not request a restart');
    assert.ok(consoleLines.some((l) => l.startsWith('error STOPPED: HCNetSDK failed 3 times')));
    const settings = await provider.getSettings();
    assert.match(sdkStatus(settings), /^STOPPED/);
    assert.ok(settings.some((s) => s.key === 'resumeRestarts' && s.type === 'button'));

    // Our own restart did not happen, so the next load is the user's reload: it resets.
    const reloaded = new HikvisionSdkProvider();
    assert.doesNotMatch(sdkStatus(await reloaded.getSettings()), /^STOPPED/);
    for (let i = 0; i < 3; i++) fatal(reloaded, 'worker exited');
    assert.equal(restartRequests.length, 4);
    await reloaded.putSetting('resumeRestarts', undefined);
    assert.equal(restartRequests.length, 5, 'the button resumes and restarts once');
    assert.doesNotMatch(sdkStatus(await reloaded.getSettings()), /^STOPPED/);
    process.removeAllListeners('SIGTERM');
});
