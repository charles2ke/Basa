import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { care } from './care.ts';

export interface StoredCollection {
    value: unknown;
    updatedAt: string;
}

export interface PushSubscriptionRecord {
    endpoint: string;
    p256dh: string;
    auth: string;
    person: string;
    language: string;
    timeZone: string;
    reminders: boolean;
    escalations: boolean;
}

export interface PutResult {
    /** False when the stored document is newer than the submitted one. */
    applied: boolean;
    current: StoredCollection;
}

/**
 * Durable key/value store for the frontend collections (routines, vitals,
 * careNotes, ...). Each collection is one row; conflicts are resolved with
 * last-write-wins on the client supplied ISO `updatedAt` timestamp, matching
 * the rule db.js already uses between PouchDB and its localStorage mirror.
 * Collections with a merge rule in care.js (doses taken, help requests, ...)
 * are merged instead, so a stale device can never undo a dose someone took.
 */
export class CollectionStore {
    private readonly db: DatabaseSync;

    constructor(databasePath: string) {
        if (databasePath !== ':memory:') {
            fs.mkdirSync(path.dirname(databasePath), { recursive: true });
        }
        this.db = new DatabaseSync(databasePath);
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA busy_timeout = 5000;
            CREATE TABLE IF NOT EXISTS collections (
                key        TEXT PRIMARY KEY,
                value      TEXT NOT NULL,
                updated_at TEXT NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS push_subscriptions (
                endpoint    TEXT PRIMARY KEY,
                p256dh      TEXT NOT NULL,
                auth        TEXT NOT NULL,
                person      TEXT NOT NULL,
                language    TEXT NOT NULL,
                time_zone   TEXT NOT NULL,
                reminders   INTEGER NOT NULL,
                escalations INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS sent_notifications (
                key     TEXT PRIMARY KEY,
                sent_at TEXT NOT NULL
            ) STRICT;
        `);
    }

    ping(): boolean {
        return this.db.prepare('SELECT 1 AS ok').get()?.ok === 1;
    }

    all(): Record<string, StoredCollection> {
        const rows = this.db.prepare('SELECT key, value, updated_at FROM collections ORDER BY key').all();
        const result: Record<string, StoredCollection> = {};
        for (const row of rows) {
            result[String(row.key)] = { value: JSON.parse(String(row.value)), updatedAt: String(row.updated_at) };
        }
        return result;
    }

    get(key: string): StoredCollection | null {
        const row = this.db.prepare('SELECT value, updated_at FROM collections WHERE key = ?').get(key);
        if (!row) return null;
        return { value: JSON.parse(String(row.value)), updatedAt: String(row.updated_at) };
    }

    put(key: string, value: unknown, updatedAt: string): PutResult {
        if (care.isMergeable(key)) return this.merge(key, value, updatedAt);
        const serialised = JSON.stringify(value);
        // Insert, or overwrite only when the incoming write is not older.
        const info = this.db.prepare(`
            INSERT INTO collections (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            WHERE excluded.updated_at >= collections.updated_at
        `).run(key, serialised, updatedAt);
        return { applied: Number(info.changes) > 0, current: this.get(key) as StoredCollection };
    }

    private merge(key: string, value: unknown, updatedAt: string): PutResult {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const stored = this.get(key);
            const newest = stored && stored.updatedAt > updatedAt ? stored.updatedAt : updatedAt;
            this.db.prepare(`
                INSERT INTO collections (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).run(key, JSON.stringify(care.mergeCollection(key, stored?.value, value)), newest);
            this.db.exec('COMMIT');
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
        return { applied: true, current: this.get(key) as StoredCollection };
    }

    delete(key: string): boolean {
        return Number(this.db.prepare('DELETE FROM collections WHERE key = ?').run(key).changes) > 0;
    }

    subscriptions(): PushSubscriptionRecord[] {
        return this.db.prepare('SELECT * FROM push_subscriptions ORDER BY endpoint').all().map((row) => ({
            endpoint: String(row.endpoint),
            p256dh: String(row.p256dh),
            auth: String(row.auth),
            person: String(row.person),
            language: String(row.language),
            timeZone: String(row.time_zone),
            reminders: Number(row.reminders) === 1,
            escalations: Number(row.escalations) === 1
        }));
    }

    saveSubscription(record: PushSubscriptionRecord): void {
        this.db.prepare(`
            INSERT OR REPLACE INTO push_subscriptions
                (endpoint, p256dh, auth, person, language, time_zone, reminders, escalations)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(record.endpoint, record.p256dh, record.auth, record.person, record.language, record.timeZone,
            record.reminders ? 1 : 0, record.escalations ? 1 : 0);
    }

    deleteSubscription(endpoint: string): boolean {
        return Number(this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint).changes) > 0;
    }

    /** Reserve a notification; false when it was already sent. */
    claimSent(key: string, sentAt: string): boolean {
        return Number(this.db.prepare('INSERT OR IGNORE INTO sent_notifications (key, sent_at) VALUES (?, ?)').run(key, sentAt).changes) > 0;
    }

    releaseSent(key: string): void {
        this.db.prepare('DELETE FROM sent_notifications WHERE key = ?').run(key);
    }

    pruneSent(before: string): void {
        this.db.prepare('DELETE FROM sent_notifications WHERE sent_at < ?').run(before);
    }

    close(): void {
        this.db.close();
    }
}
