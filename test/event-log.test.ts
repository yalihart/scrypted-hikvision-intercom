import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventLog, EVENT_LOG_STORAGE_KEY } from '../src/event-log';
import { MemoryStorage } from './helpers/scrypted';

test('the ring buffer is newest first, pages with since, and persists metadata only', () => {
    const storage = new MemoryStorage();
    const log = new EventLog(storage, { size: 3, persist: true });
    const picture = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const a = log.append({ type: 'ring', at: '2026-11-24T13:00:00.000Z' });
    const b = log.append({ type: 'unlock', at: '2026-11-24T13:01:00.000Z', source: 'face', pictureBytes: picture });
    const c = log.append({ type: 'motion', at: '2026-11-24T13:02:00.000Z' });
    log.append({ type: 'hangup', at: '2026-11-24T13:03:00.000Z' });
    assert.equal(log.length, 3);
    assert.equal(log.get(a.id), undefined);
    const page = log.query({ limit: 2 });
    assert.deepEqual(
        page.events.map((e) => e.type),
        ['hangup', 'motion'],
    );
    assert.equal(page.next, c.id);
    const next = log.query({ limit: 2, since: page.next });
    assert.deepEqual(
        next.events.map((e) => e.type),
        ['unlock'],
    );
    assert.equal(log.picture(b.id)?.length, 4);
    log.flush();
    const saved = storage.getItem(EVENT_LOG_STORAGE_KEY) ?? '';
    assert.equal(saved.includes('"hangup"'), true);
    assert.equal(saved.includes('\xff'), false);
    assert.equal(
        JSON.parse(saved).some((e: { pictureBytes?: unknown }) => e.pictureBytes),
        false,
    );

    const reloaded = new EventLog(storage, { size: 3, persist: true });
    assert.equal(reloaded.query({ type: 'unlock' }).events[0]?.id, b.id);
    assert.equal(reloaded.picture(b.id), undefined);
});
