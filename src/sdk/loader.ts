/**
 * Finds and validates the HCNetSDK folder.
 *
 * Search order (first valid folder wins):
 *  1. the "HCNetSDK folder" setting (user override)
 *  2. the HIKSDK_PATH environment variable
 *  3. the copy bundled with this plugin: fs/vendor/hcnetsdk/<platform>-<arch>
 *  4. /opt/hikvision-sdk
 *
 * Validation catches the mistakes users actually make: an empty folder, the
 * wrong architecture (an x64 SDK on a Raspberry Pi), or a folder without the
 * HCNetSDKCom/ plug-ins the SDK loads at runtime.
 */

import fs from 'node:fs';
import path from 'node:path';

/** Platforms v1 supports, as "<process.platform>-<arch>" folder names. */
export const SUPPORTED_PLATFORMS = ['linux-arm64', 'linux-x64'] as const;
export type SupportedPlatform = (typeof SUPPORTED_PLATFORMS)[number];

/** ELF e_machine values for the supported architectures. */
const ELF_MACHINE: Record<string, number> = { arm64: 183, x64: 62 };

/** File access the loader needs (lets tests use a fake file system). */
export interface LoaderFs {
    existsSync(p: string): boolean;
    isDirectory(p: string): boolean;
    readHeader(p: string, bytes: number): Buffer;
}

/** Real file system access. */
export const nodeLoaderFs: LoaderFs = {
    existsSync: (p) => fs.existsSync(p),
    isDirectory: (p) => {
        try {
            return fs.statSync(p).isDirectory();
        } catch {
            return false;
        }
    },
    readHeader: (p, bytes) => {
        const fd = fs.openSync(p, 'r');
        try {
            const header = Buffer.alloc(bytes);
            fs.readSync(fd, header, 0, bytes, 0);
            return header;
        } finally {
            fs.closeSync(fd);
        }
    },
};

/** Where a candidate folder came from, for the settings UI. */
export type SdkSource = 'setting' | 'environment' | 'bundled' | 'system';

export interface SdkCandidate {
    dir: string;
    source: SdkSource;
}

export interface SdkLocation {
    dir: string;
    source: SdkSource;
}

/** Outcome of looking for the SDK, with one line per rejected candidate. */
export type SdkLookup =
    { found: true; location: SdkLocation; rejected: string[] } | { found: false; reason: string; rejected: string[] };

/** "<platform>-<arch>" for this process, or undefined when v1 does not support it. */
export function currentPlatform(
    platform: string = process.platform,
    arch: string = process.arch,
): SupportedPlatform | undefined {
    const name = `${platform}-${arch}`;
    return (SUPPORTED_PLATFORMS as readonly string[]).includes(name) ? (name as SupportedPlatform) : undefined;
}

/** Lists the folders to try, in priority order. */
export function candidateDirs(options: {
    settingDir?: string;
    env?: NodeJS.ProcessEnv;
    bundledRoot: string;
    platform: SupportedPlatform;
}): SdkCandidate[] {
    const candidates: SdkCandidate[] = [];
    const setting = options.settingDir?.trim();
    if (setting) candidates.push({ dir: setting, source: 'setting' });
    const fromEnv = options.env?.HIKSDK_PATH?.trim();
    if (fromEnv) candidates.push({ dir: fromEnv, source: 'environment' });
    candidates.push({ dir: path.join(options.bundledRoot, options.platform), source: 'bundled' });
    candidates.push({ dir: '/opt/hikvision-sdk', source: 'system' });
    return candidates;
}

/** Checks one folder; returns undefined if it is usable, otherwise the reason it is not. */
export function validateSdkDir(dir: string, arch: string, files: LoaderFs = nodeLoaderFs): string | undefined {
    const library = path.join(dir, 'libhcnetsdk.so');
    if (!files.existsSync(library)) return `${dir}: libhcnetsdk.so not found`;
    if (!files.isDirectory(path.join(dir, 'HCNetSDKCom'))) return `${dir}: HCNetSDKCom/ folder not found`;
    for (const lib of ['libhpr.so', 'libHCCore.so', 'libcrypto.so', 'libssl.so']) {
        if (!files.existsSync(path.join(dir, lib))) return `${dir}: ${lib} not found`;
    }
    const header = files.readHeader(library, 20);
    if (header.readUInt32BE(0) !== 0x7f454c46) return `${dir}: libhcnetsdk.so is not a Linux (ELF) library`;
    const machine = header.readUInt16LE(18);
    const expected = ELF_MACHINE[arch];
    if (expected !== undefined && machine !== expected) {
        const found = Object.entries(ELF_MACHINE).find(([, value]) => value === machine)?.[0] ?? `machine ${machine}`;
        return `${dir}: this SDK is built for ${found}, but Scrypted runs on ${arch}`;
    }
    return undefined;
}

/** Finds the first valid SDK folder. */
export function findSdk(options: {
    settingDir?: string;
    env?: NodeJS.ProcessEnv;
    bundledRoot: string;
    platform?: string;
    arch?: string;
    files?: LoaderFs;
}): SdkLookup {
    const platformName = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    const platform = currentPlatform(platformName, arch);
    if (!platform) {
        return {
            found: false,
            reason: `${platformName}-${arch} is not supported (supported: ${SUPPORTED_PLATFORMS.join(', ')})`,
            rejected: [],
        };
    }
    const rejected: string[] = [];
    const candidates = candidateDirs({ ...options, platform });
    for (const candidate of candidates) {
        const problem = validateSdkDir(candidate.dir, arch, options.files);
        if (!problem) return { found: true, location: candidate, rejected };
        // A missing optional location is normal; only report folders the user pointed at or that half-exist.
        if (
            candidate.source === 'setting' ||
            candidate.source === 'environment' ||
            !problem.endsWith('libhcnetsdk.so not found')
        ) {
            rejected.push(problem);
        }
    }
    return { found: false, reason: 'no usable HCNetSDK folder found', rejected };
}
