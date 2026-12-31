/* basa - shared care logic
 *
 * Pure functions (no DOM, no storage) used by the dashboard, by db.js when it
 * merges a server copy, and by the optional API server for push reminders.
 */
(function (root) {
    'use strict';

    const DOSE_LOG_DAYS = 180; // how long individual doses are kept
    const REMINDER_LATE_LIMIT_MINUTES = 60; // a reminder later than this is no longer useful
    const ESCALATION_LATE_LIMIT_MINUTES = 12 * 60;
    const DEFAULT_GRACE_MINUTES = 30;
    const DOSE_KEY_PATTERN = /^(\d{4}-\d{2}-\d{2})\|(.+)$/;
    const TAKE_ID_PATTERN = /^[A-Za-z0-9-]{1,80}$/;

    const pad = (n) => String(n).padStart(2, '0');
    const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
    const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

    // --- Dates & time zones ----------------------------------------------

    // Wall-clock date ("YYYY-MM-DD") and minutes past midnight in a time zone
    // (the runtime's own zone when none, or an unknown one, is given).
    function wallClock(now, timeZone) {
        if (timeZone) {
            try {
                const parts = {};
                new Intl.DateTimeFormat('en-US', {
                    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
                }).formatToParts(now).forEach((part) => { parts[part.type] = part.value; });
                return {
                    date: `${parts.year}-${parts.month}-${parts.day}`,
                    minutes: Number(parts.hour) * 60 + Number(parts.minute)
                };
            } catch (err) {
                /* Unknown zone: fall through to the local clock. */
            }
        }
        return {
            date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
            minutes: now.getHours() * 60 + now.getMinutes()
        };
    }

    function addDays(date, days) {
        const value = new Date(`${date}T00:00:00Z`);
        value.setUTCDate(value.getUTCDate() + days);
        return value.toISOString().slice(0, 10);
    }

    function daysBetween(from, to) {
        return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
    }

    function isDate(value) {
        return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !isNaN(Date.parse(`${value}T00:00:00Z`));
    }

    function parseTime(time) {
        const match = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim());
        if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
        return Number(match[1]) * 60 + Number(match[2]);
    }

    // --- Dose log ----------------------------------------------------------
    // { "date|routineId": { name, time, category, takes: { id: { at, by } }, undone: { id: true } } }
    // Every "taken" tick gets its own id and an undo only cancels the ids it has
    // seen. Merging is a plain union, so a device that never heard about a tick
    // cannot turn that dose back into an untaken one.

    function doseKey(date, routineId) {
        return `${date}|${routineId}`;
    }

    function activeTakes(entry) {
        if (!isObject(entry) || !isObject(entry.takes)) return [];
        const undone = isObject(entry.undone) ? entry.undone : {};
        return Object.keys(entry.takes)
            .filter((id) => !has(undone, id))
            .map((id) => entry.takes[id])
            .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    }

    function isTaken(entry) {
        return activeTakes(entry).length > 0;
    }

    function takenAt(entry) {
        const takes = activeTakes(entry);
        return takes.length > 0 ? takes[0].at : null;
    }

    function newId() {
        const random = root.crypto && root.crypto.getRandomValues
            ? Array.from(root.crypto.getRandomValues(new Uint32Array(2)), (n) => n.toString(36)).join('')
            : Math.random().toString(36).slice(2);
        return `${Date.now().toString(36)}-${random}`;
    }

    function recordTake(log, date, routine, take) {
        const key = doseKey(date, routine.id);
        const entry = log[key] || {};
        return Object.assign({}, log, {
            [key]: {
                name: String(routine.name || ''),
                time: String(routine.time || ''),
                category: String(routine.category || ''),
                takes: Object.assign({}, entry.takes, { [newId()]: { at: take.at, by: take.by || '' } }),
                undone: Object.assign({}, entry.undone)
            }
        });
    }

    function recordUndo(log, date, routine) {
        const key = doseKey(date, routine.id);
        // Without an entry the tick came from an older version; an empty entry overrides it
        const entry = log[key] || { name: String(routine.name || ''), time: String(routine.time || ''), category: String(routine.category || ''), takes: {} };
        const undone = Object.assign({}, entry.undone);
        Object.keys(entry.takes || {}).forEach((id) => { undone[id] = true; });
        return Object.assign({}, log, { [key]: Object.assign({}, entry, { undone }) });
    }

    // Taken state for one dose, including ticks stored by versions without a log
    function isDoseTaken(routine, date, log) {
        const entry = log[doseKey(date, routine.id)];
        if (entry) return isTaken(entry);
        return !!routine.completed && routine.completedOn === date;
    }

    function pruneDoseLog(log, today) {
        const oldest = addDays(today, -DOSE_LOG_DAYS);
        const kept = {};
        Object.keys(log).forEach((key) => {
            const match = DOSE_KEY_PATTERN.exec(key);
            if (match && match[1] >= oldest) kept[key] = log[key];
        });
        return kept;
    }

    // --- Conflict-free merging ----------------------------------------------

    // Deep copy with sorted keys, so equal records always serialise identically
    function canonical(value) {
        if (Array.isArray(value)) return value.map(canonical);
        if (!isObject(value)) return value;
        const sorted = {};
        Object.keys(value).sort().forEach((key) => {
            if (key !== '__proto__' && value[key] !== undefined) sorted[key] = canonical(value[key]);
        });
        return sorted;
    }

    const serialise = (value) => JSON.stringify(canonical(value));

    function mergeDoseLogs(a, b) {
        const merged = {};
        [a, b].forEach((log) => {
            if (!isObject(log)) return;
            Object.keys(log).forEach((key) => {
                const entry = log[key];
                if (!DOSE_KEY_PATTERN.test(key) || !isObject(entry)) return;
                const current = merged[key] || { takes: {}, undone: {} };
                // The label is informational; pick deterministically when it was edited
                const label = (field) => [String(entry[field] || ''), String(current[field] || '')].sort()[1];
                const takes = Object.assign({}, current.takes);
                Object.keys(isObject(entry.takes) ? entry.takes : {}).forEach((id) => {
                    const take = entry.takes[id];
                    if (!TAKE_ID_PATTERN.test(id) || !isObject(take) || typeof take.at !== 'string') return;
                    takes[id] = { at: take.at, by: String(take.by || '') };
                });
                const undone = Object.assign({}, current.undone);
                Object.keys(isObject(entry.undone) ? entry.undone : {}).forEach((id) => {
                    if (TAKE_ID_PATTERN.test(id)) undone[id] = true;
                });
                merged[key] = { name: label('name'), time: label('time'), category: label('category'), takes, undone };
            });
        });
        return canonical(merged);
    }

    // Newest edit of each record wins, whatever happened to the other records
    function newerRecord(a, b) {
        const left = String(a.updatedAt || '');
        const right = String(b.updatedAt || '');
        if (left !== right) return left > right ? a : b;
        return serialise(a) >= serialise(b) ? a : b;
    }

    // Two helpers may claim the same request while offline: the first claim
    // stands. Releasing a request starts a new round, so an old claim that is
    // still cached somewhere cannot come back.
    function strongerClaim(a, b) {
        const roundA = Number(a.claimRound) || 0;
        const roundB = Number(b.claimRound) || 0;
        if (roundA !== roundB) return roundA > roundB ? a : b;
        if (!a.claimedBy || !b.claimedBy) return a.claimedBy ? a : b;
        const orderA = `${a.claimedAt || ''}|${a.claimedBy}`;
        const orderB = `${b.claimedAt || ''}|${b.claimedBy}`;
        return orderA <= orderB ? a : b;
    }

    function mergeRequest(a, b) {
        const claim = strongerClaim(a, b);
        const earliest = (field) => [a[field], b[field]].filter(Boolean).sort()[0] || null;
        const base = serialise(a) >= serialise(b) ? a : b;
        return Object.assign({}, base, {
            claimRound: Number(claim.claimRound) || 0,
            claimedBy: claim.claimedBy || '',
            claimedAt: claim.claimedAt || null,
            doneAt: earliest('doneAt'),
            deletedAt: earliest('deletedAt')
        });
    }

    function mergeLists(a, b, mergeRecord) {
        const byId = new Map();
        [a, b].forEach((list) => {
            if (!Array.isArray(list)) return;
            list.forEach((record) => {
                if (!isObject(record) || record.id === undefined || record.id === null) return;
                const id = String(record.id);
                byId.set(id, byId.has(id) ? mergeRecord(byId.get(id), record) : record);
            });
        });
        return Array.from(byId.keys()).sort().map((id) => canonical(byId.get(id)));
    }

    function mergeStock(a, b) {
        const merged = {};
        [a, b].forEach((stock) => {
            if (!isObject(stock)) return;
            Object.keys(stock).forEach((id) => {
                if (id === '__proto__' || !isObject(stock[id])) return;
                merged[id] = has(merged, id) ? newerRecord(merged[id], stock[id]) : stock[id];
            });
        });
        return canonical(merged);
    }

    const MERGERS = {
        doseLog: (a, b) => pruneDoseLog(mergeDoseLogs(a, b), new Date().toISOString().slice(0, 10)),
        helpRequests: (a, b) => mergeLists(a, b, mergeRequest),
        wellnessJournal: (a, b) => mergeLists(a, b, newerRecord),
        medStock: mergeStock
    };

    const isMergeable = (key) => has(MERGERS, key);

    function mergeCollection(key, a, b) {
        return MERGERS[key](a, b);
    }

    // --- Reminders & escalation ---------------------------------------------

    // Notifications that are due right now. `date|routine` identifies the dose,
    // so the caller can remember what was sent and never repeat it.
    function dueNotifications(input) {
        const clock = wallClock(input.now, input.timeZone);
        const log = isObject(input.doseLog) ? input.doseLog : {};
        const escalation = input.escalation || {};
        const grace = Number(escalation.graceMinutes) > 0 ? Number(escalation.graceMinutes) : DEFAULT_GRACE_MINUTES;
        const due = [];

        (Array.isArray(input.routines) ? input.routines : []).forEach((routine) => {
            const scheduled = isObject(routine) ? parseTime(routine.time) : null;
            if (scheduled === null || routine.archived === true) return;
            // Yesterday is included so a late-evening dose still escalates after midnight
            [clock.date, addDays(clock.date, -1)].forEach((date) => {
                if (isDate(routine.startDate) && routine.startDate > date) return;
                if (isDate(routine.endDate) && routine.endDate < date) return;
                const late = daysBetween(date, clock.date) * 1440 + clock.minutes - scheduled;
                if (late < 0 || isDoseTaken(routine, date, log)) return;
                const item = { date, routineId: routine.id, name: String(routine.name || ''), dosage: String(routine.dosage || ''), time: routine.time };
                if (late <= REMINDER_LATE_LIMIT_MINUTES) {
                    due.push(Object.assign({ kind: 'reminder', key: `reminder|${doseKey(date, routine.id)}|${routine.time}` }, item));
                }
                if (escalation.enabled && escalation.contact && routine.category === 'medication'
                    && late >= grace && late <= grace + ESCALATION_LATE_LIMIT_MINUTES) {
                    due.push(Object.assign({ kind: 'missed', key: `missed|${doseKey(date, routine.id)}`, contact: escalation.contact }, item));
                }
            });
        });
        return due;
    }

    const NOTIFICATION_TEXT = {
        en: { reminder: 'Time for %s', missed: 'Missed dose: %s', reminderBody: 'Scheduled for %s.', missedBody: 'Scheduled for %s and not marked as taken yet.' },
        hi: { reminder: '%s का समय', missed: 'छूटी हुई खुराक: %s', reminderBody: 'निर्धारित समय: %s', missedBody: 'निर्धारित समय: %s। अभी तक ली गई के रूप में दर्ज नहीं है।' },
        bn: { reminder: '%s-এর সময় হয়েছে', missed: 'বাদ পড়া ডোজ: %s', reminderBody: 'নির্ধারিত সময়: %s', missedBody: 'নির্ধারিত সময়: %s। এখনও নেওয়া হয়েছে বলে চিহ্নিত নয়।' }
    };

    function notificationText(item, language) {
        const text = has(NOTIFICATION_TEXT, language) ? NOTIFICATION_TEXT[language] : NOTIFICATION_TEXT.en;
        const body = text[`${item.kind}Body`].replace('%s', () => item.time);
        return {
            title: text[item.kind].replace('%s', () => item.name),
            body: item.kind === 'reminder' && item.dosage ? `${body} ${item.dosage}` : body,
            tag: item.key
        };
    }

    // --- Adherence, stock & expiry -------------------------------------------

    // Taken / missed doses per medication over the last `days` days. Doses that
    // are not due yet are left out rather than counted as missed.
    function adherence(input) {
        const log = isObject(input.doseLog) ? input.doseLog : {};
        const clock = wallClock(input.now, input.timeZone);
        const first = addDays(clock.date, 1 - input.days);
        const logged = Object.keys(log).filter((key) => DOSE_KEY_PATTERN.test(key)).map((key) => key.slice(0, 10)).sort();
        const grace = Number(input.graceMinutes) > 0 ? Number(input.graceMinutes) : DEFAULT_GRACE_MINUTES;
        const rows = input.routines.filter((r) => r.category === 'medication').map((routine) => {
            const start = isDate(routine.startDate) ? routine.startDate : logged[0];
            const scheduled = parseTime(routine.time);
            const row = { id: routine.id, name: routine.name, dosage: routine.dosage, time: routine.time, taken: 0, missed: 0, missedDates: [] };
            for (let date = first; date <= clock.date; date = addDays(date, 1)) {
                const afterStartDate = !start || date >= start;
                const beforeEndDate = !isDate(routine.endDate) || date <= routine.endDate;
                if (afterStartDate && beforeEndDate && isDoseTaken(routine, date, log)) {
                    row.taken += 1;
                } else if (start && afterStartDate && beforeEndDate && scheduled !== null) {
                    const late = daysBetween(date, clock.date) * 1440 + clock.minutes - scheduled;
                    if (late >= grace) {
                        row.missed += 1;
                        row.missedDates.push(date);
                    }
                }
            }
            row.percent = row.taken + row.missed > 0 ? Math.round((row.taken / (row.taken + row.missed)) * 100) : null;
            return row;
        });
        const taken = rows.reduce((sum, row) => sum + row.taken, 0);
        const missed = rows.reduce((sum, row) => sum + row.missed, 0);
        return { from: first, to: clock.date, rows, taken, missed, percent: taken + missed > 0 ? Math.round((taken / (taken + missed)) * 100) : null };
    }

    // Pills left = last manual count minus the doses ticked since that count.
    // Deriving it means two devices can never subtract the same dose twice.
    function stockStatus(routine, record, log, now) {
        if (!isObject(record) || !(Number(record.count) >= 0)) return null;
        const perDose = Number(record.perDose) > 0 ? Number(record.perDose) : 1;
        const countedAt = String(record.countedAt || '');
        let doses = 0;
        Object.keys(log).forEach((key) => {
            const match = DOSE_KEY_PATTERN.exec(key);
            if (!match || match[2] !== String(routine.id)) return;
            const at = takenAt(log[key]);
            if (at && at > countedAt) doses += 1;
        });
        const remaining = Math.max(0, Number(record.count) - doses * perDose);
        const daysLeft = Math.floor(remaining / perDose);
        return {
            remaining,
            daysLeft,
            low: daysLeft <= (Number(record.warnDays) >= 0 ? Number(record.warnDays) : 7),
            // Older doses drop out of the log, so an old count can no longer be trusted
            stale: now.getTime() - Date.parse(countedAt) > (DOSE_LOG_DAYS - 7) * 86400000
        };
    }

    function expiryStatus(doc, today, warnDays) {
        if (!isDate(doc.expiry)) return null;
        const days = daysBetween(today, doc.expiry);
        return { days, expired: days < 0, soon: days >= 0 && days <= (warnDays === undefined ? 30 : warnDays) };
    }

    // --- Calendar export -------------------------------------------------------

    function icsText(value) {
        return String(value || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
    }

    // RFC 5545 limits lines to 75 octets; continuation lines start with a space
    function icsFold(line) {
        const size = (char) => {
            const code = char.codePointAt(0);
            return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
        };
        let folded = '';
        let length = 0;
        for (const char of line) {
            if (length + size(char) > 73) {
                folded += '\r\n ';
                length = 1;
            }
            folded += char;
            length += size(char);
        }
        return folded;
    }

    // Times stay floating when no valid zone is configured, otherwise TZID
    // delegates DST interpretation to the client's IANA database. There is no
    // VTIMEZONE: finite generated rules can become wrong when timezone laws change.
    function buildIcs(input) {
        const clock = wallClock(input.now, input.timeZone);
        const stamp = `${input.now.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
        const compact = (date) => date.replace(/-/g, '');
        let timeZone = '';
        if (input.timeZone) {
            try {
                new Intl.DateTimeFormat('en-US', { timeZone: input.timeZone });
                timeZone = input.timeZone;
            } catch (err) {
                // An invalid or absent zone retains the original floating-time behavior.
            }
        }
        const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//basa//care calendar//EN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:Basa'];
        input.routines.forEach((routine) => {
            if (routine.archived === true) return;
            const scheduled = parseTime(routine.time);
            if (scheduled === null) return;
            const start = isDate(routine.startDate) ? routine.startDate : clock.date;
            const dateTime = `${compact(start)}T${pad(Math.floor(scheduled / 60))}${pad(scheduled % 60)}00`;
            const startLine = `DTSTART${timeZone ? `;TZID=${timeZone}` : ''}:${dateTime}`;
            lines.push('BEGIN:VEVENT', `UID:routine-${icsText(routine.id)}@basa`, `DTSTAMP:${stamp}`,
                startLine, 'DURATION:PT15M', 'RRULE:FREQ=DAILY',
                `SUMMARY:${icsText(routine.name)}`, `DESCRIPTION:${icsText(routine.dosage)}`,
                'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:PT0M', `DESCRIPTION:${icsText(routine.name)}`, 'END:VALARM', 'END:VEVENT');
        });
        input.events.forEach((event) => {
            if (!isDate(event.date)) return;
            lines.push('BEGIN:VEVENT', `UID:event-${icsText(event.id)}@basa`, `DTSTAMP:${stamp}`,
                `DTSTART;VALUE=DATE:${compact(event.date)}`, `DTEND;VALUE=DATE:${compact(addDays(event.date, 1))}`,
                `SUMMARY:${icsText(event.name)}`, `DESCRIPTION:${icsText([event.category, event.assignee].filter(Boolean).join(' - '))}`, 'END:VEVENT');
        });
        lines.push('END:VCALENDAR');
        return `${lines.map(icsFold).join('\r\n')}\r\n`;
    }

    // --- Passphrase encryption ---------------------------------------------------

    const KDF_ITERATIONS = 600000;
    const MAX_KDF_ITERATIONS = 5000000; // refuse files that would freeze the browser

    function toBase64(bytes) {
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return root.btoa(binary);
    }

    function fromBase64(text) {
        const binary = root.atob(text);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    function webCrypto() {
        if (!root.crypto || !root.crypto.subtle) throw new Error('crypto-unavailable');
        return root.crypto;
    }

    function deriveBits(secret, salt, iterations) {
        const subtle = webCrypto().subtle;
        return subtle.importKey('raw', new root.TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits'])
            .then((key) => subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256))
            .then((bits) => new Uint8Array(bits));
    }

    async function encryptBackup(backup, passphrase) {
        const crypto = webCrypto();
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const key = await crypto.subtle.importKey('raw', await deriveBits(passphrase, salt, KDF_ITERATIONS), 'AES-GCM', false, ['encrypt']);
        const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new root.TextEncoder().encode(JSON.stringify(backup)));
        return {
            app: 'basa', encrypted: true, version: 1,
            kdf: { name: 'PBKDF2-SHA256', iterations: KDF_ITERATIONS, salt: toBase64(salt) },
            iv: toBase64(iv), data: toBase64(new Uint8Array(data))
        };
    }

    function isEncryptedBackup(value) {
        return isObject(value) && value.app === 'basa' && value.encrypted === true;
    }

    // Rejects with "wrong-passphrase" or "invalid-file"
    async function decryptBackup(file, passphrase) {
        const crypto = webCrypto();
        let salt; let iv; let data;
        const iterations = file && file.kdf ? file.kdf.iterations : 0;
        try {
            if (!isEncryptedBackup(file) || file.version !== 1 || file.kdf.name !== 'PBKDF2-SHA256') throw new Error('invalid-file');
            if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_KDF_ITERATIONS) throw new Error('invalid-file');
            salt = fromBase64(file.kdf.salt);
            iv = fromBase64(file.iv);
            data = fromBase64(file.data);
            if (iv.length !== 12 || salt.length < 8) throw new Error('invalid-file');
        } catch (err) {
            throw new Error('invalid-file');
        }
        const key = await crypto.subtle.importKey('raw', await deriveBits(passphrase, salt, iterations), 'AES-GCM', false, ['decrypt']);
        let plain;
        try {
            plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
        } catch (err) {
            throw new Error('wrong-passphrase');
        }
        try {
            return JSON.parse(new root.TextDecoder().decode(plain));
        } catch (err) {
            throw new Error('invalid-file');
        }
    }

    async function hashPin(pin) {
        const salt = webCrypto().getRandomValues(new Uint8Array(16));
        return { salt: toBase64(salt), iterations: KDF_ITERATIONS, hash: toBase64(await deriveBits(pin, salt, KDF_ITERATIONS)) };
    }

    async function checkPin(pin, record) {
        return toBase64(await deriveBits(pin, fromBase64(record.salt), record.iterations)) === record.hash;
    }

    // --- Apple Health / Samsung Health files -----------------------------------------

    const APPLE_TYPES = {
        HKQuantityTypeIdentifierHeartRate: 'pulse',
        HKQuantityTypeIdentifierBloodPressureSystolic: 'systolic',
        HKQuantityTypeIdentifierBloodPressureDiastolic: 'diastolic',
        HKQuantityTypeIdentifierBloodGlucose: 'glucose',
        HKQuantityTypeIdentifierBodyTemperature: 'temp'
    };
    const METRIC_LIMITS = { pulse: [20, 250], systolic: [50, 280], diastolic: [30, 180], glucose: [20, 700], temp: [30, 45] };

    // Collects readings and averages them per day and metric
    function createHealthCollector() {
        const days = {};
        return {
            add(date, metric, value) {
                const limits = METRIC_LIMITS[metric];
                if (!isDate(date) || !limits || !(value >= limits[0] && value <= limits[1])) return;
                days[date] = days[date] || {};
                const slot = days[date][metric] || (days[date][metric] = { sum: 0, count: 0 });
                slot.sum += value;
                slot.count += 1;
            },
            entries(source) {
                return Object.keys(days).sort().map((date) => {
                    const entry = { date, systolic: null, diastolic: null, pulse: null, glucose: null, temp: null, source };
                    Object.keys(days[date]).forEach((metric) => {
                        const average = days[date][metric].sum / days[date][metric].count;
                        entry[metric] = metric === 'temp' ? Math.round(average * 10) / 10 : Math.round(average);
                    });
                    return entry;
                });
            }
        };
    }

    // Apple's export.xml can be hundreds of megabytes, so it is read in chunks
    function createAppleHealthParser() {
        const collector = createHealthCollector();
        let rest = '';
        return {
            push(chunk) {
                const text = rest + chunk;
                const pattern = /<Record\b[^>]*>/g;
                let consumed = 0;
                let match;
                while ((match = pattern.exec(text))) {
                    consumed = pattern.lastIndex;
                    const attribute = (name) => {
                        const found = new RegExp(`\\s${name}="([^"]*)"`).exec(match[0]);
                        return found ? found[1] : '';
                    };
                    const type = attribute('type');
                    if (!has(APPLE_TYPES, type)) continue;
                    const metric = APPLE_TYPES[type];
                    const unit = attribute('unit');
                    let value = parseFloat(attribute('value'));
                    if (metric === 'glucose' && /^mmol/i.test(unit)) value *= 18.016;
                    if (metric === 'temp' && unit === 'degF') value = (value - 32) * 5 / 9;
                    collector.add(attribute('startDate').slice(0, 10), metric, value);
                }
                // Keep only an unfinished tag for the next chunk
                const open = text.lastIndexOf('<');
                rest = open >= consumed ? text.slice(open) : '';
            },
            entries: () => collector.entries('Apple Health (imported)')
        };
    }

    function splitCsvLine(line) {
        const cells = [];
        let cell = '';
        let quoted = false;
        for (let i = 0; i < line.length; i += 1) {
            const char = line[i];
            if (quoted && char === '"' && line[i + 1] === '"') { cell += '"'; i += 1; }
            else if (char === '"') quoted = !quoted;
            else if (char === ',' && !quoted) { cells.push(cell); cell = ''; }
            else cell += char;
        }
        cells.push(cell);
        return cells;
    }

    // Samsung Health exports one CSV per data type: a metadata line, then the header
    function parseSamsungHealth(text) {
        const collector = createHealthCollector();
        const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
        const headerAt = lines.slice(0, 2).findIndex((line) => /(^|[,.])start_time(,|$)/.test(line));
        if (headerAt === -1) return [];
        const header = splitCsvLine(lines[headerAt]).map((name) => name.trim().split('.').pop());
        const columns = { heart_rate: 'pulse', systolic: 'systolic', diastolic: 'diastolic', glucose: 'glucose', temperature: 'temp' };
        const startColumn = header.indexOf('start_time');
        const offsetColumn = header.indexOf('time_offset');
        lines.slice(headerAt + 1).forEach((line) => {
            if (!line.trim()) return;
            const cells = splitCsvLine(line);
            const raw = String(cells[startColumn] || '').trim();
            let date = raw.slice(0, 10);
            const offset = /^UTC([+-])(\d{2}):?(\d{2})$/.exec(offsetColumn === -1 ? '' : String(cells[offsetColumn] || '').trim());
            const instant = Date.parse(`${raw.replace(' ', 'T')}Z`);
            if (offset && !isNaN(instant)) {
                const minutes = (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === '-' ? -1 : 1);
                date = new Date(instant + minutes * 60000).toISOString().slice(0, 10);
            }
            Object.keys(columns).forEach((name) => {
                const index = header.indexOf(name);
                if (index === -1) return;
                let value = parseFloat(cells[index]);
                if (name === 'glucose' && value < 40) value *= 18.016; // stored in mmol/L
                collector.add(date, columns[name], value);
            });
        });
        return collector.entries('Samsung Health (imported)');
    }

    const BasaCare = {
        DOSE_LOG_DAYS, DEFAULT_GRACE_MINUTES,
        wallClock, addDays, daysBetween, isDate, parseTime, newId,
        doseKey, isTaken, takenAt, recordTake, recordUndo, isDoseTaken, pruneDoseLog,
        canonical, serialise, isMergeable, mergeCollection,
        dueNotifications, notificationText,
        adherence, stockStatus, expiryStatus, buildIcs,
        encryptBackup, decryptBackup, isEncryptedBackup, hashPin, checkPin,
        createAppleHealthParser, parseSamsungHealth
    };

    root.BasaCare = BasaCare;
    if (typeof module !== 'undefined' && module.exports) module.exports = BasaCare;
}(typeof window !== 'undefined' ? window : globalThis));
