import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

test('README: the switching-over section tells users to drop the old HomeKit exposure and not run two re-locks', () => {
    const cutover =
        readme.split('\n### Switching over from `@vityevato/hikvision-doorbell`\n')[1]?.split('\n## ')[0] ?? '';
    assert.match(cutover, /Turn off HomeKit on the old doorbell/);
    assert.match(cutover, /Disable auto re-lock on the old lock/);
});

test('README: the bundled OpenSSL versions are named and marked end-of-life', () => {
    assert.match(readme, /end-of-life OpenSSL \(`1\.1\.1i` on arm64, `1\.0\.2t` on x64\)/);
});

test('README: the crash recovery path and the 15-second replay window are documented', () => {
    assert.match(readme, /asks Scrypted to restart it/);
    assert.match(readme, /for 15 seconds after arming/);
});

test('README documents SIP media, the HomeKit talk caveat, locks, events, and the local API bind', () => {
    assert.match(readme, /Call audio path/);
    assert.match(readme, /SIP media/);
    assert.match(readme, /HomeKit two-way talk caveat/);
    assert.match(readme, /Lock count/);
    assert.match(readme, /call state/);
    assert.match(readme, /Expose API to local network/);
    assert.match(readme, /127\.0\.0\.1:18789/);
    assert.match(readme, /WebRTC/);
    assert.doesNotMatch(readme, /devices 68\/69/);
    assert.match(readme, /child Lock device/);
});
