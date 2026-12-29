import type { Logger } from 'pino';
import webpush from 'web-push';
import { z } from 'zod';
import { care } from './care.ts';
import type { DueNotification } from './care.ts';
import type { Config, PushConfig } from './config.ts';
import type { CollectionStore, PushSubscriptionRecord } from './store.ts';

/** Push services of the major browsers; anything else would let a client aim requests at other hosts. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', '*.push.apple.com', '*.notify.windows.com'];

const TICK_MS = 30_000;
const SENT_MARKER_DAYS = 7;
const MAX_SUBSCRIPTIONS = 100;

export function isAllowedPushEndpoint(endpoint: string, extraHosts: string[] = []): boolean {
    let url: URL;
    try {
        url = new URL(endpoint);
    } catch {
        return false;
    }
    if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
    return [...PUSH_HOSTS, ...extraHosts].some((host) => (
        host.startsWith('*.') ? url.hostname.endsWith(host.slice(1)) : url.hostname === host
    ));
}

export const subscriptionSchema = z.object({
    subscription: z.object({
        endpoint: z.string().max(2048),
        expirationTime: z.number().nullish(),
        keys: z.object({
            p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}={0,2}$/),
            auth: z.string().regex(/^[A-Za-z0-9_-]{20,30}={0,2}$/)
        }).strict()
    }).strict(),
    person: z.string().trim().max(100),
    language: z.string().max(10),
    timeZone: z.string().max(64),
    reminders: z.boolean(),
    escalations: z.boolean()
}).strict();

export const endpointSchema = z.object({ endpoint: z.string().max(2048) }).strict();

const settingsSchema = z.object({
    escalation: z.boolean().catch(false),
    graceMinutes: z.number().int().min(5).max(720).catch(30),
    contact: z.string().catch(''),
    timeZone: z.string().catch('')
}).catch({ escalation: false, graceMinutes: 30, contact: '', timeZone: '' });

export type SendPush = (subscription: PushSubscriptionRecord, payload: string, push: PushConfig) => Promise<unknown>;

const sendWebPush: SendPush = (subscription, payload, push) => webpush.sendNotification(
    { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
    payload,
    { vapidDetails: push, TTL: 3600, urgency: 'high', timeout: 10_000 }
);

const samePerson = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export interface PushDependencies {
    config: Config;
    store: CollectionStore;
    logger: Logger;
    send?: SendPush;
}

/**
 * Sends reminders to the devices that asked for them, and one alert per missed
 * dose to the named caregiver. Does nothing without VAPID keys or subscriptions.
 */
export class PushScheduler {
    private readonly deps: PushDependencies;
    private readonly send: SendPush;
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(deps: PushDependencies) {
        this.deps = deps;
        this.send = deps.send ?? sendWebPush;
    }

    start(): void {
        if (!this.deps.config.push || this.timer) return;
        const run = (): void => {
            this.tick().catch((err: unknown) => this.deps.logger.error({ err }, 'push scheduler failed'));
        };
        run();
        this.timer = setInterval(run, TICK_MS);
        this.timer.unref();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    canSubscribe(endpoint: string): boolean {
        const known = this.deps.store.subscriptions();
        return known.length < MAX_SUBSCRIPTIONS || known.some((s) => s.endpoint === endpoint);
    }

    async tick(now: Date = new Date()): Promise<void> {
        const { config, store } = this.deps;
        if (!config.push || this.running) return;
        this.running = true;
        try {
            store.pruneSent(new Date(now.getTime() - SENT_MARKER_DAYS * 86_400_000).toISOString());
            const subscriptions = store.subscriptions();
            if (subscriptions.length === 0) return;

            const settings = settingsSchema.parse(store.get('careSettings')?.value ?? {});
            const routines = store.get('routines')?.value;
            const doseLog = store.get('doseLog')?.value;
            const due = (timeZone: string): DueNotification[] => care.dueNotifications({
                now, timeZone, routines, doseLog,
                escalation: { enabled: settings.escalation, graceMinutes: settings.graceMinutes, contact: settings.contact }
            });

            for (const subscription of subscriptions.filter((s) => s.reminders)) {
                for (const item of due(settings.timeZone || subscription.timeZone)) {
                    if (item.kind === 'reminder') await this.deliver(`${item.key}|${subscription.endpoint}`, item, [subscription], now);
                }
            }

            const contacts = subscriptions.filter((s) => s.escalations && samePerson(s.person, settings.contact));
            // Nobody to tell yet: leave the dose unmarked so it is sent if the caregiver subscribes in time
            if (contacts.length === 0) return;
            for (const item of due(settings.timeZone || (contacts[0] as PushSubscriptionRecord).timeZone)) {
                if (item.kind === 'missed') await this.deliver(item.key, item, contacts, now);
            }
        } finally {
            this.running = false;
        }
    }

    /** Send a test notification; resolves false when the push service refused it. */
    async test(endpoint: string): Promise<boolean> {
        const subscription = this.deps.store.subscriptions().find((s) => s.endpoint === endpoint);
        if (!subscription) return false;
        return await this.push(subscription, { title: 'Basa', body: '✓', tag: 'test' }) === 'sent';
    }

    // The marker is written before sending, so a crash or a second process can
    // never repeat an alert; it is only removed when no device could be reached.
    private async deliver(key: string, item: DueNotification, targets: PushSubscriptionRecord[], now: Date): Promise<void> {
        const { store } = this.deps;
        if (!store.claimSent(key, now.toISOString())) return;
        const results = await Promise.all(targets.map((target) => this.push(target, care.notificationText(item, target.language))));
        if (!results.includes('sent')) store.releaseSent(key);
    }

    private async push(subscription: PushSubscriptionRecord, message: object): Promise<'sent' | 'failed'> {
        const { config, store, logger } = this.deps;
        if (!config.push || !isAllowedPushEndpoint(subscription.endpoint, config.push.allowedHosts)) return 'failed';
        try {
            await this.send(subscription, JSON.stringify(message), config.push);
            return 'sent';
        } catch (err) {
            const status = (err as { statusCode?: number }).statusCode;
            // The browser dropped this subscription; keeping it would only fail again
            if (status === 404 || status === 410) store.deleteSubscription(subscription.endpoint);
            logger.warn({ status, host: new URL(subscription.endpoint).hostname }, 'push notification not delivered');
            return 'failed';
        }
    }
}
