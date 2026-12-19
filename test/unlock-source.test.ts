import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identifyUnlockActor, unlockSourceFromAcs, unlockSourceFromType, unlockTypeLabel } from '../src/unlock-source';
import { decodeAlarm } from '../src/events';
import { AlarmCommand } from '../src/sdk/constants';
import fs from 'node:fs';
import path from 'node:path';

const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/alarms-kv9503.json'), 'utf8'))
    .alarms as Array<{
    name: string;
    command: number;
    length: number;
    hex: string;
}>;

function payload(fixture: (typeof fixtures)[0]): Uint8Array {
    const bytes = Buffer.alloc(fixture.length);
    Buffer.from(fixture.hex, 'hex').copy(bytes);
    return bytes;
}

test('unlock types map to the API enum, including face from the recorded 0x1132 log', () => {
    assert.equal(unlockSourceFromType(8), 'face');
    assert.equal(unlockSourceFromType(3), 'card');
    assert.equal(unlockSourceFromType(9), 'fingerprint');
    assert.equal(unlockSourceFromType(1), 'password');
    assert.equal(unlockSourceFromType(5), 'platform');
    assert.equal(unlockSourceFromType(6), 'remote');
    assert.equal(unlockSourceFromType(99), 'other');
    assert.equal(unlockTypeLabel(8), 'face');
    assert.equal(unlockSourceFromAcs(5, 75), 'face');
    assert.deepEqual(identifyUnlockActor('card', 'A1B2'), { card: 'A1B2' });
    assert.deepEqual(identifyUnlockActor('face', '2'), { person: '2' });
});

test('the recorded unlock log is face with Door1 and person 2; door-not-closed and forced open are typed', () => {
    const unlock = fixtures.find((f) => f.name.includes('unlock log'))!;
    const decoded = decodeAlarm(unlock.command, payload(unlock));
    assert.deepEqual(decoded.event, { kind: 'unlocked', doorNo: 1, source: 'face', lockName: 'Door1', person: '2' });
    assert.equal(unlock.command, AlarmCommand.VideoIntercomEvent);

    const notClosed = fixtures.find((f) => f.name.includes('door not closed'))!;
    assert.deepEqual(decodeAlarm(notClosed.command, payload(notClosed)).event, { kind: 'door-not-closed', doorNo: 1 });
    assert.equal(notClosed.command, AlarmCommand.VideoIntercomAlarm);

    const forced = fixtures.find((f) => f.name.includes('opened by force'))!;
    assert.deepEqual(decodeAlarm(forced.command, payload(forced)).event, { kind: 'door-forced', doorNo: 1 });
});
