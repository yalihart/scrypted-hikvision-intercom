import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { candidateDirs, currentPlatform, findSdk, validateSdkDir, type LoaderFs } from '../src/sdk/loader';

/** A fake filesystem holding complete SDK folders for the given ELF machine numbers. */
function fakeFs(sdks: Record<string, number>): LoaderFs {
    const files = new Set<string>();
    const dirs = new Set<string>();
    for (const dir of Object.keys(sdks)) {
        for (const lib of ['libhcnetsdk.so', 'libhpr.so', 'libHCCore.so', 'libcrypto.so', 'libssl.so'])
            files.add(path.join(dir, lib));
        dirs.add(path.join(dir, 'HCNetSDKCom'));
    }
    return {
        existsSync: (p) => files.has(p) || dirs.has(p),
        isDirectory: (p) => dirs.has(p),
        readHeader: (p) => {
            const header = Buffer.alloc(20);
            header.writeUInt32BE(0x7f454c46, 0);
            header.writeUInt16LE(sdks[path.dirname(p)], 18);
            return header;
        },
    };
}

const ARM64 = 183;
const X64 = 62;

test('only linux-arm64 and linux-x64 are supported', () => {
    assert.equal(currentPlatform('linux', 'arm64'), 'linux-arm64');
    assert.equal(currentPlatform('linux', 'x64'), 'linux-x64');
    assert.equal(currentPlatform('win32', 'x64'), undefined);
    assert.equal(currentPlatform('darwin', 'arm64'), undefined);
});

test('candidates are setting, HIKSDK_PATH, bundled, then /opt', () => {
    const dirs = candidateDirs({
        settingDir: '/s',
        env: { HIKSDK_PATH: '/e' },
        bundledRoot: '/b',
        platform: 'linux-arm64',
    });
    assert.deepEqual(
        dirs.map((d) => `${d.source}:${d.dir}`),
        ['setting:/s', 'environment:/e', 'bundled:/b/linux-arm64', 'system:/opt/hikvision-sdk'],
    );
});

test('the bundled SDK is used when nothing overrides it', () => {
    const result = findSdk({
        bundledRoot: '/b',
        platform: 'linux',
        arch: 'arm64',
        env: {},
        files: fakeFs({ '/b/linux-arm64': ARM64 }),
    });
    assert.ok(result.found);
    assert.deepEqual(result.location, { dir: '/b/linux-arm64', source: 'bundled' });
});

test('a user SDK folder wins over the bundled one', () => {
    const files = fakeFs({ '/mine': ARM64, '/b/linux-arm64': ARM64 });
    const result = findSdk({
        settingDir: '/mine',
        bundledRoot: '/b',
        platform: 'linux',
        arch: 'arm64',
        env: {},
        files,
    });
    assert.ok(result.found);
    assert.equal(result.location.source, 'setting');
});

test('an SDK for the wrong architecture is rejected with a clear reason', () => {
    assert.match(
        validateSdkDir('/x', 'arm64', fakeFs({ '/x': X64 })) ?? '',
        /built for x64, but Scrypted runs on arm64/,
    );
    const result = findSdk({
        settingDir: '/x',
        bundledRoot: '/none',
        platform: 'linux',
        arch: 'arm64',
        env: {},
        files: fakeFs({ '/x': X64 }),
    });
    assert.equal(result.found, false);
    assert.ok(result.rejected.some((line) => line.includes('built for x64')));
});

test('a folder without HCNetSDKCom is rejected', () => {
    const files = fakeFs({ '/y': ARM64 });
    const noCom: LoaderFs = {
        ...files,
        existsSync: (p) => !p.endsWith('HCNetSDKCom') && files.existsSync(p),
        isDirectory: () => false,
    };
    assert.match(validateSdkDir('/y', 'arm64', noCom) ?? '', /HCNetSDKCom/);
});

test('an unsupported platform says so', () => {
    const result = findSdk({ bundledRoot: '/b', platform: 'win32', arch: 'x64', env: {}, files: fakeFs({}) });
    assert.equal(result.found, false);
    if (!result.found) assert.match(result.reason, /win32-x64 is not supported/);
});
