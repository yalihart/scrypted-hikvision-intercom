import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

test('README: the Cutover section tells users to drop the old HomeKit exposure and not run two re-locks', () => {
    const cutover = readme.split('\n## Cutover\n')[1]?.split('\n## ')[0] ?? '';
    assert.match(cutover, /Remove the old doorbell's HomeKit exposure/);
    assert.match(cutover, /Do not run both auto re-locks/);
});

test('README: the bundled OpenSSL versions are named and marked end-of-life', () => {
    assert.match(readme, /OpenSSL: \*\*1\.1\.1i\*\* for arm64 and \*\*1\.0\.2t\*\* for x64/);
    assert.match(readme, /end-of-life/);
});

test('README: the S4 fatal path and the replay window are documented', () => {
    assert.match(readme, /deviceManager\.requestRestart\(\)/);
    assert.match(readme, /For 15 seconds after each arm/);
});

test('README documents SIP media, the HomeKit Talk caveat, locks, events, and the local API bind', () => {
    assert.match(readme, /Call audio path/);
    assert.match(readme, /SIP media/);
    assert.match(readme, /HomeKit Talk caveat/);
    assert.match(readme, /startIntercom/);
    assert.match(readme, /Lock count/);
    assert.match(readme, /call state/);
    assert.match(readme, /Expose API to local network/);
    assert.match(readme, /binds \*\*127\.0\.0\.1\*\*/);
    assert.match(readme, /structured JSON errors/);
    assert.doesNotMatch(readme, /devices 68\/69/);
    assert.match(readme, /each door gets a child lock/);
});
