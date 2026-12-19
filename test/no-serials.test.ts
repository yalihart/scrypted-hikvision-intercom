import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A Hikvision serial: model, 8-digit date, then letters and a long counter, e.g. ...20260101ENAB1234567. */
const SERIAL = /DS-[A-Z0-9-]+?\d{8}[A-Z]{2,8}\d{6,}/g;
const TEXT_FILE = /\.(md|ts|js|json|txt|sh)$/;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'out', 'vendor']);

/** Tracked files from git, or, in an unpacked source archive (no .git), every file on disk. */
function sourceFiles(root: string): string[] {
    if (fs.existsSync(path.join(root, '.git'))) {
        return execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
    }
    const files: string[] = [];
    const walk = (dir: string) => {
        for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
            const rel = path.join(dir, entry.name);
            if (!entry.isDirectory()) files.push(rel);
            else if (!SKIP_DIRS.has(entry.name)) walk(rel);
        }
    };
    walk('');
    return files;
}

/** Real-looking serials in the source text files under root (fake test serials contain TEST). */
function findSerials(root: string): string[] {
    const found: string[] = [];
    for (const file of sourceFiles(root).filter((f) => TEXT_FILE.test(f))) {
        const full = path.join(root, file);
        if (!fs.existsSync(full)) continue;
        for (const match of fs.readFileSync(full, 'utf8').match(SERIAL) ?? []) {
            if (!match.includes('TEST')) found.push(`${file}: ${match.slice(0, 14)}…`);
        }
    }
    return found;
}

test('N5: no real device serial number is committed (fake test serials contain TEST)', () => {
    const root = path.join(__dirname, '..');
    assert.ok(sourceFiles(root).length > 20);
    assert.deepEqual(findSerials(root), []);
});

test('R5: without .git (an unpacked source archive) the scan walks the files and still works', () => {
    // Built at runtime so this file does not contain a real-looking serial itself.
    const fakeReal = (counter: string) => ['DS-KV9503-WBE1', '0020990101', 'ENAB', counter].join('');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-git-'));
    try {
        fs.mkdirSync(path.join(dir, 'docs'));
        fs.mkdirSync(path.join(dir, 'node_modules'));
        fs.writeFileSync(path.join(dir, 'docs', 'fake.md'), 'DS-KV9503-WBE10020990101ENTEST0001');
        fs.writeFileSync(path.join(dir, 'docs', 'real.md'), fakeReal('1234567'));
        fs.writeFileSync(path.join(dir, 'node_modules', 'x.md'), fakeReal('7654321'));
        assert.deepEqual(findSerials(dir), ['docs/real.md: DS-KV9503-WBE1…']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
