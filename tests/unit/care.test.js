const { webcrypto } = require('node:crypto');
const { TextEncoder, TextDecoder } = require('node:util');

let care;

beforeEach(() => {
  jest.resetModules();
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  care = require('../../care.js');
});

const pill = { id: 1, name: 'Amlodipine', time: '08:00', category: 'medication', dosage: '5mg' };
const day = (offset = 0) => care.addDays(new Date().toISOString().slice(0, 10), offset);
const take = (log, date, by = 'A') => care.recordTake(log, date, pill, { at: `${date}T08:05:00.000Z`, by });

describe('dose log', () => {
  test('a device that never heard about a tick cannot un-take the dose', () => {
    const key = care.doseKey(day(), 1);
    const deviceA = take({}, day());
    const deviceB = care.recordUndo({}, day(), pill); // B saw the dose as pending
    for (const merged of [care.mergeCollection('doseLog', deviceA, deviceB), care.mergeCollection('doseLog', deviceB, deviceA)]) {
      expect(care.isTaken(merged[key])).toBe(true);
    }
  });

  test('an undo only cancels ticks it has seen and survives merging', () => {
    const key = care.doseKey(day(), 1);
    const shared = take({}, day());
    const undone = care.recordUndo(shared, day(), pill);
    expect(care.isTaken(care.mergeCollection('doseLog', shared, undone)[key])).toBe(false);
    const retaken = take(shared, day(), 'B');
    expect(care.isTaken(care.mergeCollection('doseLog', undone, retaken)[key])).toBe(true);
  });

  test('merging is commutative, idempotent and drops malformed or very old entries', () => {
    const a = Object.assign(take(take({}, day()), day(-400)), { junk: 1, [`${day()}|x`]: 'nope' });
    const b = take({}, day(-1));
    const ab = care.mergeCollection('doseLog', a, b);
    expect(JSON.stringify(ab)).toBe(JSON.stringify(care.mergeCollection('doseLog', b, a)));
    expect(JSON.stringify(care.mergeCollection('doseLog', ab, ab))).toBe(JSON.stringify(ab));
    expect(Object.keys(ab)).toEqual([`${day(-1)}|1`, `${day()}|1`]);
    expect(care.mergeCollection('doseLog', undefined, null)).toEqual({});
  });
});

describe('help requests, journal and stock merging', () => {
  const merge = (a, b) => care.mergeCollection('helpRequests', [a], [b])[0];
  const open = { id: 'r1', title: 'Clinic', claimRound: 0, claimedBy: '', claimedAt: null };

  test('the first claim stands and a release beats an older claim', () => {
    const early = { ...open, claimedBy: 'Asha', claimedAt: '2026-01-01T10:00:00Z' };
    const late = { ...open, claimedBy: 'Ravi', claimedAt: '2026-01-01T11:00:00Z' };
    expect(merge(late, early).claimedBy).toBe('Asha');
    expect(merge(early, late).claimedBy).toBe('Asha');
    expect(merge(open, late).claimedBy).toBe('Ravi');
    expect(merge(early, { ...open, claimRound: 1 }).claimedBy).toBe('');
  });

  test('done and deleted requests stay that way', () => {
    const done = { ...open, doneAt: '2026-01-02T00:00:00Z' };
    const deleted = { ...open, deletedAt: '2026-01-03T00:00:00Z' };
    expect(merge(done, deleted)).toMatchObject({ doneAt: done.doneAt, deletedAt: deleted.deletedAt });
  });

  test('the newest edit of each journal entry and pill count wins', () => {
    const older = { id: 'j', mood: 1, updatedAt: '2026-01-01' };
    const newer = { id: 'j', mood: 5, updatedAt: '2026-01-02' };
    expect(care.mergeCollection('wellnessJournal', [newer], [older, { id: 'k' }]).map((e) => e.mood)).toEqual([5, undefined]);
    expect(care.mergeCollection('medStock', { 1: older }, { 1: newer, 2: older })).toMatchObject({ 1: { mood: 5 }, 2: { mood: 1 } });
    const tieA = { id: 'j', mood: 1, updatedAt: 'x' };
    const tieB = { id: 'j', mood: 2, updatedAt: 'x' };
    expect(care.mergeCollection('wellnessJournal', [tieA], [tieB])).toEqual(care.mergeCollection('wellnessJournal', [tieB], [tieA]));
  });
});

describe('due notifications', () => {
  const at = (iso) => new Date(iso);
  const due = (iso, extra = {}) => care.dueNotifications({
    now: at(iso), timeZone: 'Asia/Kolkata', routines: [pill], doseLog: {},
    escalation: { enabled: true, graceMinutes: 30, contact: 'Asha' }, ...extra
  });

  test('reminds in the hour after the scheduled time in the parent\'s time zone', () => {
    expect(due('2026-05-01T02:29:00Z')).toEqual([]); // 07:59 IST
    expect(due('2026-05-01T02:30:00Z').map((n) => n.kind)).toEqual(['reminder']);
    expect(due('2026-05-01T04:00:00Z').map((n) => n.kind)).toEqual(['missed']); // 09:30, too late to remind
  });

  test('escalates past the grace period with one stable key per dose, also after midnight', () => {
    expect(due('2026-05-01T03:00:00Z').map((n) => n.key)).toEqual(['reminder|2026-05-01|1|08:00', 'missed|2026-05-01|1']);
    const late = { routines: [{ ...pill, time: '23:45' }] };
    expect(due('2026-05-01T19:00:00Z', late).map((n) => n.key)).toContain('missed|2026-05-01|1'); // 00:30 IST next day
    expect(due('2026-05-01T15:01:00Z')).toEqual([]); // beyond the 12-hour delivery window after grace
  });

  test('keeps a missed-dose delivery window after a long configured grace period', () => {
    const late = due('2026-05-01T21:00:00Z', {
      timeZone: 'UTC',
      escalation: { enabled: true, graceMinutes: 13 * 60, contact: 'Asha' }
    });
    expect(late.map((n) => n.key)).toContain('missed|2026-05-01|1');
    expect(due('2026-05-02T10:00:00Z', {
      timeZone: 'UTC',
      escalation: { enabled: true, graceMinutes: 13 * 60, contact: 'Asha' }
    }).map((n) => n.key)).not.toContain('missed|2026-05-01|1');
  });

  test('does not remind or escalate archived routines', () => {
    expect(due('2026-05-01T03:00:00Z', { routines: [{ ...pill, archived: true, endDate: '2026-05-01' }] })).toEqual([]);
  });

  test('stays quiet for taken doses, other categories, disabled escalation and future routines', () => {
    const log = care.recordTake({}, '2026-05-01', pill, { at: '2026-05-01T02:35:00Z' });
    expect(due('2026-05-01T03:10:00Z', { doseLog: log })).toEqual([]);
    expect(due('2026-05-01T04:00:00Z', { routines: [{ ...pill, category: 'therapy' }] })).toEqual([]);
    expect(due('2026-05-01T04:00:00Z', { escalation: { enabled: false } })).toEqual([]);
    expect(due('2026-05-01T03:10:00Z', { routines: [{ ...pill, startDate: '2026-05-02' }, null, { time: 'later' }] })).toEqual([]);
    expect(due('2026-05-01T03:10:00Z', { routines: 'broken', timeZone: 'Not/AZone' })).toEqual([]);
  });

  test('text follows the language and never interprets $ patterns in names', () => {
    const item = { kind: 'reminder', key: 'k', name: '$& pill', time: '08:00', dosage: '5mg' };
    expect(care.notificationText(item, 'en')).toEqual({ title: 'Time for $& pill', body: 'Scheduled for 08:00. 5mg', tag: 'k' });
    expect(care.notificationText({ ...item, kind: 'missed' }, 'hi').title).toContain('छूटी');
    expect(care.notificationText(item, 'constructor').title).toContain('Time for');
  });
});

describe('adherence, stock and expiry', () => {
  test('counts taken and missed doses but not doses that are not due yet', () => {
    const log = care.recordTake({}, '2026-05-01', pill, { at: '2026-05-01T08:05:00Z' });
    const report = care.adherence({ routines: [pill], doseLog: log, days: 7, now: new Date('2026-05-03T07:00:00Z'), timeZone: 'UTC' });
    expect(report).toMatchObject({ from: '2026-04-27', to: '2026-05-03', taken: 1, missed: 1, percent: 50 });
    expect(report.rows[0].missedDates).toEqual(['2026-05-02']);
    const empty = care.adherence({ routines: [pill], doseLog: {}, days: 7, now: new Date(), timeZone: 'UTC' });
    expect(empty).toMatchObject({ taken: 0, missed: 0, percent: null });
  });

  test('counts archived routines through their inclusive end date only', () => {
    const archived = { ...pill, archived: true, startDate: '2026-04-29', endDate: '2026-05-01' };
    const log = care.recordTake({}, '2026-05-01', archived, { at: '2026-05-01T08:05:00Z' });
    const report = care.adherence({
      routines: [archived], doseLog: log, days: 5,
      now: new Date('2026-05-03T23:59:00Z'), timeZone: 'UTC'
    });
    expect(report.rows[0]).toMatchObject({ taken: 1, missed: 2, missedDates: ['2026-04-29', '2026-04-30'] });
    expect(report.rows[0].missedDates).not.toContain('2026-05-02');

    const invalidPeriod = care.adherence({
      routines: [{ ...archived, startDate: '2026-05-02', endDate: '2026-05-01' }],
      doseLog: log, days: 5, now: new Date('2026-05-03T23:59:00Z'), timeZone: 'UTC'
    });
    expect(invalidPeriod.rows[0]).toMatchObject({ taken: 0, missed: 0, percent: null });
  });

  test('applies grace elapsed across midnight instead of ending the dose day at midnight', () => {
    const routine = { ...pill, time: '23:45', startDate: '2026-04-30' };
    const report = (iso) => care.adherence({
      routines: [routine], doseLog: {}, days: 2, graceMinutes: 60,
      now: new Date(iso), timeZone: 'Asia/Kolkata'
    });
    expect(report('2026-04-30T19:00:00Z').rows[0].missedDates).not.toContain('2026-04-30'); // 00:30 IST, 45 minutes late
    expect(report('2026-04-30T19:15:00Z').rows[0].missedDates).toContain('2026-04-30'); // 00:45 IST, grace reached
  });

  test('pills left follow the doses ticked since the last count', () => {
    const now = new Date();
    let log = take(take(take({}, day(-3)), day(-1)), day());
    const record = { count: 10, perDose: 2, warnDays: 3, countedAt: `${day(-2)}T00:00:00.000Z` };
    expect(care.stockStatus(pill, record, log, now)).toEqual({ remaining: 6, daysLeft: 3, low: true, stale: false });
    log = care.recordUndo(log, day(), pill);
    expect(care.stockStatus(pill, record, log, now)).toMatchObject({ remaining: 8, low: false });
    expect(care.stockStatus(pill, { ...record, countedAt: `${day(-175)}T00:00:00.000Z` }, log, now).stale).toBe(true);
    expect(care.stockStatus(pill, undefined, log, now)).toBeNull();
  });

  test('documents warn 30 days before they expire', () => {
    expect(care.expiryStatus({ expiry: '2026-05-31' }, '2026-05-01')).toEqual({ days: 30, expired: false, soon: true });
    expect(care.expiryStatus({ expiry: '2026-06-01' }, '2026-05-01').soon).toBe(false);
    expect(care.expiryStatus({ expiry: '2026-04-30' }, '2026-05-01').expired).toBe(true);
    expect(care.expiryStatus({}, '2026-05-01')).toBeNull();
  });
});

describe('calendar export', () => {
  test('writes escaped, folded events with a daily alarm for routines', () => {
    const ics = care.buildIcs({
      now: new Date('2026-05-01T10:00:00Z'), timeZone: 'UTC',
      routines: [{ ...pill, name: 'Pill; one, two\nthree', dosage: 'दवा '.repeat(30) }, { id: 2, time: 'later' }],
      events: [{ id: 5, name: 'Clinic', date: '2026-05-31', category: 'Medical', assignee: 'Asha' }, { id: 6, date: 'soon' }]
    });
    expect(ics).toContain('SUMMARY:Pill\\; one\\, two\\nthree\r\n');
    expect(ics).toContain('DTSTART;TZID=UTC:20260501T080000\r\nDURATION:PT15M\r\nRRULE:FREQ=DAILY');
    expect(ics).toContain('BEGIN:VALARM');
    expect(ics).toContain('DTSTART;VALUE=DATE:20260531\r\nDTEND;VALUE=DATE:20260601');
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    ics.split('\r\n').forEach((line) => expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75));
    expect(ics.replace(/\r\n /g, '')).toContain('दवा '.repeat(30).trim());
  });

  test('uses the configured time zone for recurring local times and keeps unconfigured times floating', () => {
    const build = (extra = {}) => care.buildIcs({
      now: new Date('2026-05-01T12:00:00Z'),
      routines: [{ ...pill }, { ...pill, id: 2, archived: true, endDate: '2026-05-01' }],
      events: [],
      ...extra
    });
    const zoned = build({ timeZone: 'America/New_York' });
    expect(zoned).toContain('DTSTART;TZID=America/New_York:20260501T080000');
    expect(zoned).toContain('RRULE:FREQ=DAILY');
    expect(zoned).not.toContain('BEGIN:VTIMEZONE');
    expect(zoned.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(build()).toContain('DTSTART:20260501T080000');
  });

  test('preserves a non-DST IANA zone without inventing timezone rules', () => {
    const ics = care.buildIcs({
      now: new Date('2026-05-01T12:00:00Z'), timeZone: 'Asia/Kolkata',
      routines: [{ ...pill }], events: []
    });
    expect(ics).toContain('DTSTART;TZID=Asia/Kolkata:20260501T080000');
    expect(ics).toContain('RRULE:FREQ=DAILY');
    expect(ics).not.toContain('BEGIN:VTIMEZONE');
  });
});

describe('encrypted backup and PIN', () => {
  test('round-trips identical records and fails cleanly on a wrong passphrase', async () => {
    const backup = { app: 'basa', version: 1, data: { careNotes: [{ text: 'দাদু ভালো আছেন 🙂' }] } };
    const file = JSON.parse(JSON.stringify(await care.encryptBackup(backup, 'correct horse')));
    expect(care.isEncryptedBackup(file)).toBe(true);
    expect(JSON.stringify(file)).not.toContain('careNotes');
    expect(await care.decryptBackup(file, 'correct horse')).toEqual(backup);
    await expect(care.decryptBackup(file, 'wrong')).rejects.toThrow('wrong-passphrase');
  }, 20000);

  test('refuses malformed files and absurd iteration counts', async () => {
    const file = { app: 'basa', encrypted: true, version: 1, kdf: { name: 'PBKDF2-SHA256', iterations: 1e9, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' }, iv: 'AAAAAAAAAAAAAAAA', data: 'AAAA' };
    await expect(care.decryptBackup(file, 'x')).rejects.toThrow('invalid-file');
    await expect(care.decryptBackup({ ...file, kdf: undefined }, 'x')).rejects.toThrow('invalid-file');
    await expect(care.decryptBackup({ ...file, iv: '%%%', kdf: { ...file.kdf, iterations: 1 } }, 'x')).rejects.toThrow('invalid-file');
  });

  test('a PIN is stored as a salted hash', async () => {
    const record = await care.hashPin('2468');
    expect(JSON.stringify(record)).not.toContain('2468');
    expect(await care.checkPin('2468', record)).toBe(true);
    expect(await care.checkPin('2469', record)).toBe(false);
  }, 20000);
});

describe('health file import', () => {
  test('reads Apple Health records split across chunks, converting units', () => {
    const xml = `<?xml version="1.0"?><HealthData>
      <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2026-05-01 08:00:00 +0530" value="70"/>
      <Record type="HKQuantityTypeIdentifierHeartRate" unit="count/min" startDate="2026-05-01 09:00:00 +0530" value="80"/>
      <Record type="HKQuantityTypeIdentifierBloodGlucose" unit="mmol&lt;180.1558800000541&gt;/L" startDate="2026-05-01 09:00:00 +0530" value="5.5"/>
      <Record type="HKQuantityTypeIdentifierBodyTemperature" unit="degF" startDate="2026-05-02 09:00:00 +0530" value="98.6"/>
      <Record type="HKQuantityTypeIdentifierStepCount" unit="count" startDate="2026-05-02 09:00:00 +0530" value="99"/>
    </HealthData>`;
    for (const size of [7, 64, xml.length]) {
      const parser = care.createAppleHealthParser();
      for (let i = 0; i < xml.length; i += size) parser.push(xml.slice(i, i + size));
      const source = 'Apple Health (imported)';
      expect(parser.entries()).toEqual([
        { date: '2026-05-01', systolic: null, diastolic: null, pulse: 75, glucose: 99, temp: null, source },
        { date: '2026-05-02', systolic: null, diastolic: null, pulse: null, glucose: null, temp: 37, source }
      ]);
    }
  });

  test('reads Samsung Health CSV files using the recorded UTC offset', () => {
    const csv = 'com.samsung.shealth.blood_pressure,1,2\n'
      + 'com.samsung.health.blood_pressure.start_time,com.samsung.health.blood_pressure.time_offset,com.samsung.health.blood_pressure.systolic,com.samsung.health.blood_pressure.diastolic,comment\n'
      + '2026-05-01 20:00:00.000,UTC+0530,130,85,"after tea, seated"\n';
    expect(care.parseSamsungHealth(csv)).toEqual([
      { date: '2026-05-02', systolic: 130, diastolic: 85, pulse: null, glucose: null, temp: null, source: 'Samsung Health (imported)' }
    ]);
    expect(care.parseSamsungHealth('a,b\n1,2')).toEqual([]);
  });
});
