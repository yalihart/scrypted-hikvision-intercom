import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    hashesEqual,
    hasScope,
    parseBearer,
    sha256Hex,
    tokenHash,
    TokenStore,
    TOKEN_STORAGE_KEY,
} from '../../src/local-api/tokens';
import { MemoryStorage } from '../helpers/scrypted';

test('create stores only a sha256 hash and prefix, and reveals the token once', () => {
    const storage = new MemoryStorage();
    const store = new TokenStore(storage);
    const { record, token } = store.create('Home Assistant', ['read', 'control']);
    assert.match(token, /^hik_[0-9a-f]{8}_/);
    assert.equal(token.startsWith(record.prefix + '_'), true);
    assert.equal(record.hash, tokenHash(token));
    assert.equal(record.hash.startsWith('sha256:'), true);
    assert.equal(record.hash.slice(7), sha256Hex(token));
    const saved = storage.getItem(TOKEN_STORAGE_KEY) ?? '';
    assert.equal(saved.includes(token), false);
    assert.equal(JSON.stringify(store.list()).includes(token), false);
    assert.equal(store.pendingReveal()?.token, token);
    store.dismissReveal();
    assert.equal(store.pendingReveal(), undefined);
});

test('verify accepts the token and rejects a wrong one; revoke and rotate work', () => {
    const store = new TokenStore(new MemoryStorage());
    const { token, record } = store.create('Workshop', ['read', 'unlock']);
    assert.equal(store.verify(token)?.id, record.id);
    assert.equal(store.verify(token)?.scopes.includes('unlock'), true);
    assert.equal(store.verify(token.slice(0, -1) + 'x'), undefined);
    assert.equal(store.verify(undefined), undefined);

    const rotated = store.rotate(record.id);
    assert.ok(rotated);
    assert.equal(store.verify(token), undefined);
    assert.equal(store.verify(rotated!.token)?.id, record.id);
    store.dismissReveal();

    assert.equal(store.revoke(record.id), true);
    assert.equal(store.verify(rotated!.token), undefined);
    assert.equal(store.list().length, 0);
});

test('hashesEqual is true only for equal hashes and hasScope treats admin as all scopes', () => {
    const a = tokenHash('hik_abc');
    assert.equal(hashesEqual(a, a), true);
    assert.equal(hashesEqual(a, tokenHash('hik_xyz')), false);
    assert.equal(hasScope(['read'], 'read'), true);
    assert.equal(hasScope(['read'], 'unlock'), false);
    assert.equal(hasScope(['admin'], 'unlock'), true);
    assert.equal(hasScope(['admin'], 'admin'), true);
    assert.equal(hasScope(['read'], 'admin'), false);
    assert.equal(parseBearer('Bearer tok_1'), 'tok_1');
});

test('create requires a name and at least one scope', () => {
    const store = new TokenStore(new MemoryStorage());
    assert.throws(() => store.create('  ', ['read']), /name/i);
    assert.throws(() => store.create('x', []), /scope/i);
});

test('talk scope is distinct from control/read/unlock and included in admin', () => {
    const store = new TokenStore(new MemoryStorage());
    const { token } = store.create('Mobile App', ['read', 'talk']);
    const verified = store.verify(token);
    assert.ok(verified);
    assert.equal(hasScope(verified.scopes, 'read'), true);
    assert.equal(hasScope(verified.scopes, 'talk'), true);
    assert.equal(hasScope(verified.scopes, 'control'), false);
    assert.equal(hasScope(verified.scopes, 'unlock'), false);
    assert.equal(hasScope(['control'], 'talk'), false);
    assert.equal(hasScope(['admin'], 'talk'), true);
});
