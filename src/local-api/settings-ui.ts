/**
 * Settings-page rows for managing named API tokens: create, one-time reveal,
 * list (name, prefix, scopes, created, last used), revoke and rotate.
 */

import type { Setting } from '@scrypted/sdk';
import {
    API_SCOPES,
    isApiScope,
    TOKEN_CREATE_KEY,
    TOKEN_DISMISS_KEY,
    TOKEN_NAME_KEY,
    TOKEN_REVEAL_KEY,
    TOKEN_SCOPES_KEY,
    tokenRevokeKey,
    tokenRotateKey,
    type TokenStore,
} from './tokens';

const GROUP = 'Local API';
const SUB = 'Tokens';

/** Builds the token-management settings. The plaintext token is never stored. */
export function tokenSettings(store: TokenStore): Setting[] {
    const reveal = store.pendingReveal();
    const settings: Setting[] = [
        {
            group: GROUP,
            subgroup: SUB,
            key: TOKEN_NAME_KEY,
            title: 'New token name',
            description: 'A label for this token, for example "Home Assistant" or "Workshop PC".',
            placeholder: 'Home Assistant',
            value: store.pendingName,
        },
        {
            group: GROUP,
            subgroup: SUB,
            key: TOKEN_SCOPES_KEY,
            title: 'New token scopes',
            description:
                'read: status, events, recent events, snapshot, stream info and view-only WebRTC video. control: answer, reject and hang up. talk: two-way audio over WebRTC (requires read for video). unlock: open a lock (still requires confirm:true). admin: every scope.',
            multiple: true,
            choices: [...API_SCOPES],
            value: store.pendingScopes,
        },
        {
            group: GROUP,
            subgroup: SUB,
            key: TOKEN_CREATE_KEY,
            title: 'Create token',
            type: 'button',
            immediate: true,
        },
    ];
    if (reveal) {
        settings.push({
            group: GROUP,
            subgroup: SUB,
            key: TOKEN_REVEAL_KEY,
            title: `Copy this token now (${reveal.name})`,
            description:
                'This is the only time the full token is shown. It is not stored. Copy it into your app, then dismiss this notice. Reloading the plugin also hides it.',
            type: 'textarea',
            readonly: true,
            value: reveal.token,
        });
        settings.push({
            group: GROUP,
            subgroup: SUB,
            key: TOKEN_DISMISS_KEY,
            title: 'I have copied this token',
            type: 'button',
            immediate: true,
        });
    }
    for (const token of store.list()) {
        const last = token.lastUsedAt ? `last used ${token.lastUsedAt}` : 'never used';
        const scopes = token.scopes.join(', ') || 'none';
        settings.push({
            group: GROUP,
            subgroup: SUB,
            key: `localApi.token.${token.id}`,
            title: token.name,
            description: `Prefix ${token.prefix}… · scopes ${scopes} · created ${token.createdAt} · ${last}`,
            readonly: true,
            value: token.prefix,
        });
        settings.push({
            group: GROUP,
            subgroup: SUB,
            key: tokenRotateKey(token.id),
            title: `Rotate “${token.name}”`,
            description: 'Issue a new secret. The old token stops working immediately.',
            type: 'button',
            immediate: true,
        });
        settings.push({
            group: GROUP,
            subgroup: SUB,
            key: tokenRevokeKey(token.id),
            title: `Revoke “${token.name}”`,
            type: 'button',
            immediate: true,
        });
    }
    return settings;
}

/** True if putSetting should be handled by the token store, not generic storage. */
export function isTokenSettingKey(key: string): boolean {
    return (
        key === TOKEN_NAME_KEY ||
        key === TOKEN_SCOPES_KEY ||
        key === TOKEN_CREATE_KEY ||
        key === TOKEN_DISMISS_KEY ||
        key === TOKEN_REVEAL_KEY ||
        key.startsWith('localApi.revoke.') ||
        key.startsWith('localApi.rotate.') ||
        key.startsWith('localApi.token.')
    );
}

/** Applies a settings change to the token store. Throws on validation errors. */
export function putTokenSetting(store: TokenStore, key: string, value: unknown): void {
    if (key === TOKEN_NAME_KEY) {
        store.pendingName = String(value ?? '');
        return;
    }
    if (key === TOKEN_SCOPES_KEY) {
        store.pendingScopes = (Array.isArray(value) ? value : value ? [String(value)] : []).filter(
            (s): s is (typeof store.pendingScopes)[number] => isApiScope(String(s)),
        );
        return;
    }
    if (key === TOKEN_CREATE_KEY) {
        store.create(store.pendingName, store.pendingScopes);
        return;
    }
    if (key === TOKEN_DISMISS_KEY || key === TOKEN_REVEAL_KEY) {
        store.dismissReveal();
        return;
    }
    const revoke = key.match(/^localApi\.revoke\.(.+)$/);
    if (revoke) {
        store.revoke(revoke[1]);
        return;
    }
    const rotate = key.match(/^localApi\.rotate\.(.+)$/);
    if (rotate) {
        if (!store.rotate(rotate[1])) throw new Error('That token is no longer present');
        return;
    }
}
