import { createRequire } from 'node:module';

/** One notification that is due; `key` identifies it so it is only sent once. */
export interface DueNotification {
    kind: 'reminder' | 'missed';
    key: string;
    date: string;
    routineId: string | number;
    name: string;
    dosage: string;
    time: string;
    contact?: string;
}

interface Care {
    isMergeable(key: string): boolean;
    mergeCollection(key: string, stored: unknown, incoming: unknown): unknown;
    dueNotifications(input: {
        now: Date;
        timeZone: string;
        routines: unknown;
        doseLog: unknown;
        escalation?: { enabled: boolean; graceMinutes: number; contact: string };
    }): DueNotification[];
    notificationText(item: DueNotification, language: string): { title: string; body: string; tag: string };
}

/** The same rules the browser uses (care.js is a plain script shared by both). */
export const care = createRequire(import.meta.url)('../../care.js') as Care;
