import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface StoredCollection {
    value: unknown;
    updatedAt: string;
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
        const serialised = JSON.stringify(value);
        // Insert, or overwrite only when the incoming write is not older.
        const info = this.db.prepare(`
            INSERT INTO collections (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            WHERE excluded.updated_at >= collections.updated_at
        `).run(key, serialised, updatedAt);
        return { applied: Number(info.changes) > 0, current: this.get(key) as StoredCollection };
    }

    delete(key: string): boolean {
        return Number(this.db.prepare('DELETE FROM collections WHERE key = ?').run(key).changes) > 0;
    }

    close(): void {
        this.db.close();
    }
}
