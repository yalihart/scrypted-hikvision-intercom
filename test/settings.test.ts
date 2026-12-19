import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CALL_AUDIO_PATH_SDK,
    CALL_AUDIO_PATH_SIP,
    DEFAULT_HANGUP_AFTER_VIEW_CLOSED_SEC,
    doorbellSettings,
    isPasswordPlaceholder,
    applyCreatedDeviceStorage,
    createdDeviceStorageValues,
    isExistingDoorbellStorage,
    isExplicitLoopbackApiBind,
    isLoopbackApiBind,
    migrateDoorbellDefaults,
    parseLocalApiExpose,
    parseLockCount,
    parseProvidedDevices,
    readDoorbellConfig,
    SETTINGS_MIGRATED_VALUE,
    RING_SOURCE_ALARM,
    RING_SOURCE_POLL,
    RING_SOURCE_SIP,
    RING_SOURCE_SIP_AND_SDK,
    serializeSetting,
    SettingKey,
} from '../src/settings';
import { putTokenSetting, tokenSettings } from '../src/local-api/settings-ui';
import {
    TOKEN_CREATE_KEY,
    TOKEN_DISMISS_KEY,
    TOKEN_NAME_KEY,
    TOKEN_SCOPES_KEY,
    TOKEN_STORAGE_KEY,
    TokenStore,
} from '../src/local-api/tokens';

function storage(values: Record<string, string>) {
    return { getItem: (key: string) => values[key] ?? null };
}

class MemoryStorage {
    private readonly map = new Map<string, string>();
    getItem(key: string) {
        return this.map.get(key) ?? null;
    }
    setItem(key: string, value: string) {
        this.map.set(key, value);
    }
    removeItem(key: string) {
        this.map.delete(key);
    }
}

test('defaults: SDK port 8000, RTSP 554, channel 1, 10 s motion timeout', () => {
    const config = readDoorbellConfig(storage({}));
    assert.equal(config.sdkPort, 8000);
    assert.equal(config.rtspPort, 554);
    assert.equal(config.channel, 1);
    assert.equal(config.motionTimeoutSeconds, 10);
    assert.equal(config.motionPings, 1);
    assert.deepEqual(config.providedDevices, []);
});

test('stored values are read and trimmed', () => {
    const config = readDoorbellConfig(
        storage({ ip: ' 192.0.2.10 ', sdkPort: '8001', ringSource: RING_SOURCE_POLL, providedDevices: '["Locks"]' }),
    );
    assert.equal(config.ip, '192.0.2.10');
    assert.equal(config.sdkPort, 8001);
    assert.equal(config.pollCallStatus, true);
    assert.deepEqual(config.providedDevices, ['Locks']);
});

test('provided devices accept a JSON list or one bare name, and ignore unknown names', () => {
    assert.deepEqual(parseProvidedDevices('["Locks","Tamper Alert","SIP"]'), ['Locks', 'Tamper Alert']);
    assert.deepEqual(parseProvidedDevices('Contact Sensors'), ['Contact Sensors']);
    assert.deepEqual(parseProvidedDevices(null), []);
    assert.equal(serializeSetting(SettingKey.ProvidedDevices, ['Tamper Alert', 'x']), '["Tamper Alert"]');
});

test('the settings UI never contains the stored password', () => {
    const config = readDoorbellConfig(storage({ ip: 'h', username: 'admin', password: 'secret-test-value' }));
    const settings = doorbellSettings(config, { sdk: 'HCNetSDK 6.1.8.101', connection: 'connected' });
    assert.ok(!JSON.stringify(settings).includes('secret-test-value'));
    const password = settings.find((s) => s.key === SettingKey.Password);
    assert.equal(password?.type, 'password');
    assert.equal(isPasswordPlaceholder(password?.value), true);
});

test('the settings UI never contains the indoor registration password', () => {
    const config = readDoorbellConfig(
        storage({ indoorEnabled: 'true', indoorPassword: 'indoor-secret-value', password: 'door-secret-value' }),
    );
    const settings = doorbellSettings(config, { sdk: '', connection: '' });
    const json = JSON.stringify(settings);
    assert.equal(json.includes('indoor-secret-value'), false);
    assert.equal(json.includes('door-secret-value'), false);
    const indoor = settings.find((s) => s.key === SettingKey.IndoorPassword);
    assert.equal(indoor?.type, 'password');
    assert.equal(isPasswordPlaceholder(indoor?.value), true);
});

test('S1: ring detection defaults to alarm events + call status polling', () => {
    const config = readDoorbellConfig(storage({}));
    assert.equal(config.pollCallStatus, true);
    const ring = doorbellSettings(config, { sdk: '', connection: '' }).find((s) => s.key === SettingKey.RingSource);
    assert.equal(ring?.value, RING_SOURCE_POLL);
    assert.equal(readDoorbellConfig(storage({ ringSource: RING_SOURCE_ALARM })).pollCallStatus, false);
});

test('indoor SIP and local API have documented defaults', () => {
    const config = readDoorbellConfig(storage({}));
    assert.equal(config.indoor.enabled, false);
    assert.equal(config.indoor.number, '10010110001');
    assert.equal(config.indoor.bindPort, 5061);
    assert.equal(config.indoor.registrarPort, 5065);
    assert.equal(config.localApiEnabled, false);
    assert.equal(config.localApiExpose, false);
    assert.deepEqual(config.hangupOrder, ['sip', 'isapi', 'sdk', 'sip-retransmit']);
    assert.equal(config.hangupDeadlineMs, 20_000);
    assert.equal(config.hangupCallTimeoutMs, 2_000);
    assert.equal(config.localApiPort, 18789);
    assert.equal(config.localApiAllowLoopback, false);
    assert.equal(config.eventLogSize, 500);
    const settings = doorbellSettings(config, { sdk: '', connection: '' });
    assert.equal(config.sipAnswerTrigger, 'Talk button');
    assert.equal(config.callAudioPath, CALL_AUDIO_PATH_SIP);
    assert.equal(config.hangupAfterViewClosedSec, DEFAULT_HANGUP_AFTER_VIEW_CLOSED_SEC);
    assert.equal(config.maxCallLengthSec, 180);
    assert.ok(settings.some((s) => s.key === SettingKey.IndoorEnabled));
    assert.ok(settings.some((s) => s.key === SettingKey.LocalApiAllowLoopback));
    const trigger = settings.find((s) => s.key === SettingKey.SipAnswerTrigger);
    assert.equal(trigger?.value, 'Talk button');
    assert.deepEqual(trigger?.choices, ['Talk button', 'Open view', 'Never']);
});

test('SIP answer trigger is stored and falls back to Talk button', () => {
    assert.equal(readDoorbellConfig(storage({ sipAnswerTrigger: 'Open view' })).sipAnswerTrigger, 'Open view');
    assert.equal(readDoorbellConfig(storage({ sipAnswerTrigger: 'Never' })).sipAnswerTrigger, 'Never');
    assert.equal(readDoorbellConfig(storage({ sipAnswerTrigger: 'something else' })).sipAnswerTrigger, 'Talk button');
});

test('call audio path defaults to SIP media and keeps a stored SDK talk value', () => {
    assert.equal(readDoorbellConfig(storage({})).callAudioPath, CALL_AUDIO_PATH_SIP);
    assert.equal(readDoorbellConfig(storage({ callAudioPath: 'SDK talk' })).callAudioPath, CALL_AUDIO_PATH_SDK);
    assert.equal(readDoorbellConfig(storage({ callAudioPath: 'SIP media' })).callAudioPath, CALL_AUDIO_PATH_SIP);
    assert.equal(readDoorbellConfig(storage({ callAudioPath: 'nope' })).callAudioPath, CALL_AUDIO_PATH_SIP);
    assert.equal(readDoorbellConfig(storage({ ip: '192.168.1.20' })).callAudioPath, CALL_AUDIO_PATH_SDK);
    assert.equal(
        readDoorbellConfig(storage({ ip: '192.168.1.20', callAudioPath: 'SIP media' })).callAudioPath,
        CALL_AUDIO_PATH_SIP,
    );
    const settings = doorbellSettings(readDoorbellConfig(storage({})), { sdk: '', connection: '' });
    const path = settings.find((s) => s.key === SettingKey.CallAudioPath);
    assert.equal(path?.value, CALL_AUDIO_PATH_SIP);
    assert.deepEqual(path?.choices, [CALL_AUDIO_PATH_SDK, CALL_AUDIO_PATH_SIP]);
});

test('SIP codec, ptime, RTCP and source learning have validated defaults', () => {
    const defaults = readDoorbellConfig(storage({}));
    assert.equal(defaults.sipCodec, 'PCMU');
    assert.equal(defaults.sipPtimeMs, 20);
    assert.equal(defaults.sipRtcpEnabled, true);
    assert.equal(defaults.sipLearnSource, true);
    assert.equal(readDoorbellConfig(storage({ sipCodec: 'PCMA' })).sipCodec, 'PCMA');
    assert.equal(readDoorbellConfig(storage({ sipCodec: 'opus' })).sipCodec, 'PCMU');
    assert.equal(readDoorbellConfig(storage({ sipPtimeMs: '40' })).sipPtimeMs, 40);
    assert.equal(readDoorbellConfig(storage({ sipPtimeMs: '15' })).sipPtimeMs, 20);
    assert.equal(readDoorbellConfig(storage({ sipRtcpEnabled: 'false' })).sipRtcpEnabled, false);
    assert.equal(readDoorbellConfig(storage({ sipLearnSource: 'false' })).sipLearnSource, false);
    const settings = doorbellSettings(defaults, { sdk: '', connection: '' });
    assert.equal(settings.find((s) => s.key === SettingKey.SipCodec)?.value, 'PCMU');
    assert.equal(settings.find((s) => s.key === SettingKey.SipPtimeMs)?.value, 20);
    assert.equal(settings.find((s) => s.key === SettingKey.SipRtcpEnabled)?.value, true);
    assert.equal(settings.find((s) => s.key === SettingKey.SipLearnSource)?.value, true);
});

test('hang-up after view closed and max call length have documented defaults and accept 0', () => {
    const defaults = readDoorbellConfig(storage({}));
    assert.equal(defaults.hangupAfterViewClosedSec, DEFAULT_HANGUP_AFTER_VIEW_CLOSED_SEC);
    assert.equal(DEFAULT_HANGUP_AFTER_VIEW_CLOSED_SEC, 3);
    assert.equal(defaults.maxCallLengthSec, 180);
    const settings = doorbellSettings(defaults, { sdk: '', connection: '' });
    assert.equal(settings.find((s) => s.key === SettingKey.HangupAfterViewClosedSec)?.value, 3);
    assert.equal(settings.find((s) => s.key === SettingKey.MaxCallLengthSec)?.value, 180);
    assert.equal(readDoorbellConfig(storage({ hangupAfterViewClosedSec: '0' })).hangupAfterViewClosedSec, 0);
    assert.equal(readDoorbellConfig(storage({ maxCallLengthSec: '0' })).maxCallLengthSec, 0);
    assert.equal(readDoorbellConfig(storage({ hangupAfterViewClosedSec: '15' })).hangupAfterViewClosedSec, 15);
    assert.equal(readDoorbellConfig(storage({ maxCallLengthSec: 'nope' })).maxCallLengthSec, 180);
    assert.equal(readDoorbellConfig(storage({ hangupAfterViewClosedSec: '-5' })).hangupAfterViewClosedSec, 3);
});

test('Indoor SIP ring source enables sipRing and does not poll', () => {
    const sip = readDoorbellConfig(storage({ ringSource: RING_SOURCE_SIP }));
    assert.equal(sip.sipRing, true);
    assert.equal(sip.pollCallStatus, false);
    assert.equal(sip.alarmRing, false);
    const both = readDoorbellConfig(storage({ ringSource: RING_SOURCE_SIP_AND_SDK }));
    assert.equal(both.sipRing, true);
    assert.equal(both.pollCallStatus, true);
    assert.equal(both.alarmRing, true);
});

test('token settings show the plaintext only once and never persist it', () => {
    const storage = new MemoryStorage();
    const store = new TokenStore(storage);
    putTokenSetting(store, TOKEN_NAME_KEY, 'Home Assistant');
    putTokenSetting(store, TOKEN_SCOPES_KEY, ['read', 'control']);
    putTokenSetting(store, TOKEN_CREATE_KEY, true);
    const revealed = tokenSettings(store);
    const notice = revealed.find((s) => s.key === 'localApi.revealedToken');
    assert.ok(notice?.value && String(notice.value).startsWith('hik_'));
    const token = String(notice!.value);
    assert.equal((storage.getItem(TOKEN_STORAGE_KEY) ?? '').includes(token), false);
    putTokenSetting(store, TOKEN_DISMISS_KEY, true);
    const after = JSON.stringify(tokenSettings(store));
    assert.equal(after.includes(token), false);
    assert.ok(after.includes('Home Assistant'));
});

test('lock count defaults to auto (0) and caps at 16', () => {
    assert.equal(parseLockCount(null), 0);
    assert.equal(parseLockCount('2'), 2);
    assert.equal(parseLockCount('-1'), 0);
    assert.equal(parseLockCount('99'), 16);
    assert.equal(readDoorbellConfig(storage({})).lockCount, 0);
    assert.equal(readDoorbellConfig(storage({ lockCount: '1' })).lockCount, 1);
    const settings = doorbellSettings(readDoorbellConfig(storage({})), { sdk: '', connection: '' });
    assert.equal(settings.find((s) => s.key === SettingKey.LockCount)?.value, 0);
});

test('parseLocalApiExpose defaults off and migrates a stored non-loopback bind to on', () => {
    assert.equal(isLoopbackApiBind(''), true);
    assert.equal(isLoopbackApiBind('auto'), true);
    assert.equal(isLoopbackApiBind('127.0.0.1'), true);
    assert.equal(isLoopbackApiBind('::1'), true);
    assert.equal(isLoopbackApiBind('localhost'), true);
    assert.equal(isLoopbackApiBind('192.168.1.50'), false);
    assert.equal(isLoopbackApiBind('0.0.0.0'), false);
    assert.equal(parseLocalApiExpose(null, null), false);
    assert.equal(parseLocalApiExpose(null, ''), false);
    assert.equal(parseLocalApiExpose(null, 'auto'), false);
    assert.equal(parseLocalApiExpose(null, '127.0.0.1'), false);
    assert.equal(parseLocalApiExpose(null, '192.168.1.50'), true);
    assert.equal(parseLocalApiExpose(null, '0.0.0.0'), true);
    // Existing installs with a blank or auto bind keep the old LAN exposure.
    assert.equal(parseLocalApiExpose(null, null, true), true);
    assert.equal(parseLocalApiExpose(null, '', true), true);
    assert.equal(parseLocalApiExpose(null, 'auto', true), true);
    assert.equal(parseLocalApiExpose(null, '127.0.0.1', true), false);
    // An explicit toggle wins over a leftover bind address.
    assert.equal(parseLocalApiExpose('false', '192.168.1.50'), false);
    assert.equal(parseLocalApiExpose('true', '127.0.0.1'), true);
    assert.equal(readDoorbellConfig(storage({})).localApiExpose, false);
    assert.equal(readDoorbellConfig(storage({ localApiBindAddress: '192.168.1.50' })).localApiExpose, true);
    assert.equal(readDoorbellConfig(storage({ ip: '192.168.1.20' })).localApiExpose, true);
    assert.equal(
        readDoorbellConfig(storage({ ip: '192.168.1.20', localApiBindAddress: '127.0.0.1' })).localApiExpose,
        false,
    );
    assert.equal(
        readDoorbellConfig(storage({ localApiExpose: 'false', localApiBindAddress: '192.168.1.50' })).localApiExpose,
        false,
    );
    const settings = doorbellSettings(readDoorbellConfig(storage({})), { sdk: '', connection: '' });
    assert.equal(settings.find((s) => s.key === SettingKey.LocalApiExpose)?.value, false);
    assert.equal(
        settings.some((s) => s.key === SettingKey.LocalApiBindAddress),
        false,
    );
});

test('migrateDoorbellDefaults writes previous defaults only for existing installs', () => {
    const fresh: Record<string, string> = {};
    const newStorage = {
        getItem: (key: string) => fresh[key] ?? null,
        setItem: (key: string, value: string) => {
            fresh[key] = value;
        },
    };
    migrateDoorbellDefaults(newStorage);
    assert.equal(fresh[SettingKey.SettingsMigrated], SETTINGS_MIGRATED_VALUE);
    assert.equal(fresh[SettingKey.CallAudioPath], undefined);
    assert.equal(fresh[SettingKey.LocalApiExpose], undefined);
    assert.equal(readDoorbellConfig(newStorage).callAudioPath, CALL_AUDIO_PATH_SIP);
    assert.equal(readDoorbellConfig(newStorage).localApiExpose, false);

    const prior: Record<string, string> = { ip: '192.168.1.20' };
    const oldStorage = {
        getItem: (key: string) => prior[key] ?? null,
        setItem: (key: string, value: string) => {
            prior[key] = value;
        },
    };
    assert.equal(isExistingDoorbellStorage(oldStorage), true);
    migrateDoorbellDefaults(oldStorage);
    assert.equal(prior[SettingKey.CallAudioPath], CALL_AUDIO_PATH_SDK);
    assert.equal(prior[SettingKey.LocalApiExpose], 'true');
    assert.equal(readDoorbellConfig(oldStorage).callAudioPath, CALL_AUDIO_PATH_SDK);
    assert.equal(readDoorbellConfig(oldStorage).localApiExpose, true);
    // A later empty-looking read stays classified after the marker.
    migrateDoorbellDefaults(oldStorage);
    assert.equal(prior[SettingKey.CallAudioPath], CALL_AUDIO_PATH_SDK);
});

test('isExplicitLoopbackApiBind covers 127.0.0.0/8, localhost aliases, and ::1', () => {
    for (const host of [
        '127.0.0.1',
        '127.0.0.0',
        '127.255.255.255',
        '127.1.2.3',
        '::1',
        '[::1]',
        '0:0:0:0:0:0:0:1',
        'localhost',
        'localhost.',
        'LocalHost',
        'localhost.localdomain',
        'localhost.localdomain.',
        'ip6-localhost',
        '::ffff:127.0.0.1',
    ]) {
        assert.equal(isExplicitLoopbackApiBind(host), true, host);
        assert.equal(isLoopbackApiBind(host), true, host);
    }
    assert.equal(isExplicitLoopbackApiBind(''), false);
    assert.equal(isExplicitLoopbackApiBind('auto'), false);
    assert.equal(isExplicitLoopbackApiBind('192.168.1.50'), false);
    assert.equal(isExplicitLoopbackApiBind('0.0.0.0'), false);
    assert.equal(isExplicitLoopbackApiBind('128.0.0.1'), false);
    assert.equal(isExplicitLoopbackApiBind('127.256.0.1'), false);
    assert.equal(isExplicitLoopbackApiBind('example.localhost'), true);
    // Existing installs with these aliases must migrate expose off, not on.
    assert.equal(parseLocalApiExpose(null, '127.0.0.2', true), false);
    assert.equal(parseLocalApiExpose(null, 'localhost.localdomain', true), false);
    assert.equal(parseLocalApiExpose(null, 'ip6-localhost', true), false);
    assert.equal(parseLocalApiExpose(null, '::1', true), false);
});

test('Add device stamps new-install defaults so ip/user/pass are not treated as an upgrade', () => {
    const credentials = { ip: '192.168.1.20', username: 'admin', password: 'secret' };
    const stamped = createdDeviceStorageValues(credentials, false);
    assert.equal(stamped[SettingKey.SettingsMigrated], SETTINGS_MIGRATED_VALUE);
    assert.equal(stamped[SettingKey.CallAudioPath], CALL_AUDIO_PATH_SIP);
    assert.equal(stamped[SettingKey.LocalApiExpose], 'false');
    assert.equal(stamped.ip, '192.168.1.20');

    const created = new MemoryStorage();
    applyCreatedDeviceStorage(created, credentials, false);
    assert.equal(created.getItem(SettingKey.SettingsMigrated), SETTINGS_MIGRATED_VALUE);
    migrateDoorbellDefaults(created);
    assert.equal(created.getItem(SettingKey.CallAudioPath), CALL_AUDIO_PATH_SIP);
    assert.equal(created.getItem(SettingKey.LocalApiExpose), 'false');
    assert.equal(readDoorbellConfig(created).callAudioPath, CALL_AUDIO_PATH_SIP);
    assert.equal(readDoorbellConfig(created).localApiExpose, false);

    // The previous bug: writing credentials before the marker looks like an upgrade.
    const misclassified = new MemoryStorage();
    for (const [key, value] of Object.entries(credentials)) misclassified.setItem(key, value);
    migrateDoorbellDefaults(misclassified);
    assert.equal(misclassified.getItem(SettingKey.CallAudioPath), CALL_AUDIO_PATH_SDK);
    assert.equal(misclassified.getItem(SettingKey.LocalApiExpose), 'true');
});

test('imported devices stay on the existing-install migration path', () => {
    const importedValues = { ip: '192.168.1.20', username: 'admin', password: 'secret' };
    assert.equal(createdDeviceStorageValues(importedValues, true)[SettingKey.SettingsMigrated], undefined);

    // A premature marker from constructing against empty storage during discover.
    const imported = new MemoryStorage();
    imported.setItem(SettingKey.SettingsMigrated, SETTINGS_MIGRATED_VALUE);
    applyCreatedDeviceStorage(imported, importedValues, true);
    assert.equal(imported.getItem(SettingKey.SettingsMigrated), null);
    migrateDoorbellDefaults(imported);
    assert.equal(imported.getItem(SettingKey.CallAudioPath), CALL_AUDIO_PATH_SDK);
    assert.equal(imported.getItem(SettingKey.LocalApiExpose), 'true');
    assert.equal(readDoorbellConfig(imported).callAudioPath, CALL_AUDIO_PATH_SDK);
    assert.equal(readDoorbellConfig(imported).localApiExpose, true);
});
