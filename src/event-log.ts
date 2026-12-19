/**
 * In-memory ring buffer of local-API events, with optional persistence of the
 * metadata (not pictures) to plugin storage.
 */

import { randomBytes } from 'node:crypto';
import type { UnlockSource } from './unlock-source';

export type LocalEventType =
    | 'ring'
    | 'cancel'
    | 'answered'
    | 'hangup'
    | 'hangup_attempt'
    | 'unlock'
    | 'unlock_request'
    | 'door-opened'
    | 'door-closed'
    | 'door-not-closed'
    | 'door-forced'
    | 'locked'
    | 'motion'
    | 'registration'
    | 'talk';

export interface LocalEvent {
    id: string;
    type: LocalEventType;
    /** ISO-8601 timestamp in UTC. */
    at: string;
    lockId?: string;
    lockName?: string;
    source?: UnlockSource;
    person?: string;
    card?: string;
    /** Relative path of the event picture, when one was captured. */
    picture?: string;
    registration?: string;
    message?: string;
    hangupMethod?: string;
    outcome?: string;
    verified?: boolean;
    talkOwner?: string;
    talkRoute?: string;
}

export interface StoredEvent extends LocalEvent {
    /** In-memory only; never written to plugin storage. */
    pictureBytes?: Uint8Array;
}

export interface EventLogStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

export const EVENT_LOG_STORAGE_KEY = 'localApiEventLog';
export const DEFAULT_EVENT_LOG_SIZE = 500;
export const MAX_EVENT_LOG_SIZE = 1000;

export interface EventQuery {
    limit?: number;
    /** Exclusive lower bound: event id or ISO timestamp. */
    since?: string;
    /** One type, or a comma-separated list. */
    type?: string;
}

export interface EventPage {
    events: LocalEvent[];
    /** Pass as `since` to get the next older page; absent when this is the last page. */
    next?: string;
    total: number;
}

function publicEvent(event: StoredEvent): LocalEvent {
    const { pictureBytes: _pictureBytes, ...rest } = event;
    return rest;
}

function newId(): string {
    return `evt_${randomBytes(8).toString('hex')}`;
}

function typesOf(raw: string | undefined): Set<string> | undefined {
    if (!raw?.trim()) return undefined;
    return new Set(
        raw
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
    );
}

/** Newest-first ring buffer of local API events. */
export class EventLog {
    private items: StoredEvent[] = [];
    private pictures = new Map<string, Uint8Array>();
    private size: number;
    private persist: boolean;
    private saveTimer: NodeJS.Timeout | undefined;

    constructor(
        private readonly storage: EventLogStorage | undefined,
        options: { size?: number; persist?: boolean } = {},
    ) {
        this.size = clampEventLogSize(options.size ?? DEFAULT_EVENT_LOG_SIZE);
        this.persist = options.persist === true;
        if (this.persist) this.load();
    }

    get length(): number {
        return this.items.length;
    }

    configure(options: { size?: number; persist?: boolean }): void {
        if (options.size !== undefined) this.size = clampEventLogSize(options.size);
        if (options.persist !== undefined && options.persist !== this.persist) {
            this.persist = options.persist;
            if (this.persist) this.load();
            else this.storage?.setItem(EVENT_LOG_STORAGE_KEY, '');
        }
        this.trim();
        if (this.persist) this.saveSoon();
    }

    /** Appends an event. `at` defaults to now (UTC). */
    append(input: Omit<LocalEvent, 'id' | 'at'> & { id?: string; at?: string; pictureBytes?: Uint8Array }): LocalEvent {
        const id = input.id ?? newId();
        const at = input.at ?? new Date().toISOString();
        const pictureBytes = input.pictureBytes;
        const event: StoredEvent = {
            id,
            type: input.type,
            at,
            lockId: input.lockId,
            lockName: input.lockName,
            source: input.source,
            person: input.person,
            card: input.card,
            picture: pictureBytes && pictureBytes.length > 0 ? `/api/v1/events/${id}/picture` : input.picture,
            registration: input.registration,
            message: input.message,
            hangupMethod: input.hangupMethod,
            outcome: input.outcome,
            verified: input.verified,
        };
        if (pictureBytes && pictureBytes.length > 0) {
            event.pictureBytes = pictureBytes;
            this.pictures.set(id, pictureBytes);
        }
        this.items.unshift(event);
        this.trim();
        if (this.persist) this.saveSoon();
        return publicEvent(event);
    }

    get(id: string): StoredEvent | undefined {
        return this.items.find((e) => e.id === id);
    }

    picture(id: string): Uint8Array | undefined {
        return this.pictures.get(id) ?? this.get(id)?.pictureBytes;
    }

    /** Newest first, filtered by since (exclusive) and type, then limited. */
    query(query: EventQuery = {}): EventPage {
        const allowed = typesOf(query.type);
        const limit = Math.min(this.size, Math.max(1, query.limit ?? 50));
        let matched = this.items.filter((event) => !allowed || allowed.has(event.type));
        if (query.since) {
            const at = Date.parse(query.since);
            const index = matched.findIndex((e) => e.id === query.since);
            if (index >= 0) matched = matched.slice(index + 1);
            else if (!Number.isNaN(at)) matched = matched.filter((e) => Date.parse(e.at) > at);
        }
        const page = matched.slice(0, limit);
        const next = matched.length > limit ? page[page.length - 1]?.id : undefined;
        return { events: page.map(publicEvent), next, total: matched.length };
    }

    private trim(): void {
        if (this.items.length <= this.size) return;
        const removed = this.items.splice(this.size);
        for (const event of removed) this.pictures.delete(event.id);
    }

    private load(): void {
        const raw = this.storage?.getItem(EVENT_LOG_STORAGE_KEY);
        if (!raw) return;
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (!Array.isArray(parsed)) return;
            this.items = parsed
                .filter((row) => row && typeof row === 'object' && typeof (row as LocalEvent).id === 'string')
                .map((row) => {
                    const event = row as LocalEvent;
                    return { ...event, pictureBytes: undefined };
                });
            this.trim();
        } catch {
            // Corrupt storage is ignored; the buffer starts empty.
        }
    }

    private saveSoon(): void {
        if (this.saveTimer) clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => this.saveNow(), 250);
    }

    private saveNow(): void {
        this.saveTimer = undefined;
        if (!this.persist || !this.storage) return;
        const payload = JSON.stringify(this.items.map(publicEvent));
        this.storage.setItem(EVENT_LOG_STORAGE_KEY, payload);
    }

    /** Flushes a pending persist (used by tests and shutdown). */
    flush(): void {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }
        this.saveNow();
    }
}

export function clampEventLogSize(size: number): number {
    if (!Number.isInteger(size) || size < 1) return DEFAULT_EVENT_LOG_SIZE;
    return Math.min(size, MAX_EVENT_LOG_SIZE);
}
