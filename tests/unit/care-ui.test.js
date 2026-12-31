const fs = require('fs');
const path = require('path');
const { webcrypto } = require('node:crypto');
const { TextEncoder, TextDecoder } = require('node:util');

const HTML = fs.readFileSync(path.resolve(__dirname, '../../index.html'), 'utf8');
const $ = (id) => document.getElementById(id);
const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

// PBKDF2 with 600,000 rounds is slow, so wait for the visible result instead of a fixed time
async function waitFor(check) {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
  throw new Error('condition not met');
}

function submit(id) {
  $(id).dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
}

// Start the page as a browser would; localStorage is kept so reloads can be tested
function loadPage() {
  jest.resetModules();
  document.documentElement.innerHTML = HTML;
  document.body.className = '';
  delete window.BasaCareUI;
  delete window.BasaDB;
  const i18n = require('../../i18n.js');
  window.BASA_LANGUAGES = i18n.BASA_LANGUAGES;
  window.BASA_TRANSLATIONS = i18n.BASA_TRANSLATIONS;
  window.BasaCare = require('../../care.js');
  require('../../care-ui.js');
  require('../../app.js');
}

beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window, 'crypto', { configurable: true, value: webcrypto });
  window.TextEncoder = TextEncoder;
  window.TextDecoder = TextDecoder;
  window.scrollTo = jest.fn();
  window.confirm = jest.fn(() => true);
  window.fetch = jest.fn(() => Promise.reject(new Error('offline')));
  window.URL.createObjectURL = jest.fn(() => 'blob:test');
  window.URL.revokeObjectURL = jest.fn();
  jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  jest.spyOn(window, 'setInterval').mockReturnValue(0);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  delete window.Notification;
  delete window.navigator.serviceWorker;
  delete window.BasaCareUI;
});

describe('daily dose log', () => {
  test('a tick lasts for the day and the checklist is open again the next day', () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 9, 1, 9, 0));
    loadPage();
    window.toggleRoutineComplete(1);
    expect(window.state.routines[0].completed).toBe(true);

    jest.setSystemTime(new Date(2026, 9, 2, 9, 0));
    window.updateUI();
    expect(window.state.routines[0].completed).toBe(false);
    expect(window.BasaCare.isDoseTaken(window.state.routines[0], '2026-10-01', window.state.doseLog)).toBe(true);
  });

  test('undo opens the dose again', () => {
    loadPage();
    window.toggleRoutineComplete(1);
    window.toggleRoutineComplete(1);
    expect(window.state.routines[0].completed).toBe(false);
  });

  test('an evening dose ticked after midnight counts for yesterday first', () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 9, 2, 0, 20));
    loadPage();
    window.state.routines = [{ id: 9, name: 'Night pill', time: '22:00', category: 'medication', dosage: '', startDate: '2026-09-20' }];
    window.toggleRoutineComplete(9);
    const taken = (date) => window.BasaCare.isDoseTaken(window.state.routines[0], date, window.state.doseLog);
    expect([taken('2026-10-01'), taken('2026-10-02')]).toEqual([true, false]);
    window.toggleRoutineComplete(9);
    expect(taken('2026-10-02')).toBe(true);
  });

  test('a routine is removed only after confirmation', () => {
    loadPage();
    window.confirm.mockReturnValueOnce(false);
    expect(window.removeRoutine(1)).toBe(false);
    expect(window.removeRoutine(1)).toBe(true);
    expect(window.state.routines.find((r) => r.id === 1)).toMatchObject({ archived: true });
    expect(window.state.routines.find((r) => r.id === 1).endDate).toBeTruthy();
  });
});

describe('help requests, journal and starter plans', () => {
  test('malformed help-request records render safely and non-string due dates sort consistently', () => {
    loadPage();
    window.state.helpRequests = [
      { id: 1, title: { broken: true }, dueDate: { malformed: true }, createdAt: '2026-10-02T00:00:00Z', deletedAt: null, doneAt: null },
      { id: 2, title: 'Valid title', dueDate: '2026-10-01', createdAt: '2026-10-01T00:00:00Z', deletedAt: null, doneAt: null }
    ];
    window.updateUI();
    expect($('request-list').textContent).toContain('Valid title');
    expect($('request-list').textContent).toContain('[object Object]');
  });

  test('a request is claimed under the name of this device, released and completed', () => {
    loadPage();
    $('request-title').value = 'Take <b>Maa</b> to clinic';
    submit('request-form');
    expect($('request-list').innerHTML).toContain('&lt;b&gt;Maa&lt;/b&gt;');
    expect($('care-alerts-card').classList.contains('hidden')).toBe(false);

    const press = (label) => Array.from($('request-list').querySelectorAll('button')).find((b) => b.textContent === label).click();
    press('I got this');
    expect(window.state.helpRequests[0].claimedBy).toBe('');
    expect(document.activeElement).toBe($('care-person'));

    $('care-person').value = 'Asha';
    $('care-person').dispatchEvent(new Event('change'));
    press('I got this');
    expect($('request-list').textContent).toContain('Asha is on it');
    press('Release');
    expect(window.state.helpRequests[0]).toMatchObject({ claimedBy: '', claimRound: 1 });
    press('Mark Done');
    expect(window.state.helpRequests[0].doneAt).toBeTruthy();
    expect($('care-alerts-card').classList.contains('hidden')).toBe(true);
  });

  test('journal entries need content and can be deleted', () => {
    loadPage();
    submit('journal-form');
    expect(window.state.wellnessJournal).toEqual([]);
    $('journal-mood').value = '2';
    $('journal-sleep').value = '0';
    submit('journal-form');
    expect($('journal-list').textContent).toContain('Mood: Low · Sleep (hours): 0');
    $('journal-list').querySelector('button').click();
    expect($('journal-list').textContent).toBe('No journal entries yet.');
  });

  test('a starter plan never adds medicines and is not duplicated', () => {
    loadPage();
    const plan = window.BasaCareUI.TEMPLATES[0];
    window.BasaCareUI.applyTemplate(plan);
    window.BasaCareUI.applyTemplate(plan);
    const added = window.state.routines.filter((r) => r.template);
    expect(added).toHaveLength(3);
    expect(added.some((r) => r.category === 'medication')).toBe(false);
    expect(window.state.helpRequests).toHaveLength(3);
  });

  test('archived routines stay out of active lists and starter plans ignore archived duplicates', () => {
    loadPage();
    window.state.routines.push(
      { id: 91, name: 'Archived medicine', time: '08:00', category: 'medication', archived: true },
      { id: 92, name: 'Ended therapy', time: '09:00', category: 'therapy', endDate: '2026-09-30' },
      { id: 93, name: 'Archived starter routine', time: '09:00', category: 'routine', archived: true, template: 'discharge-0' }
    );
    window.updateUI();
    expect($('stock-routine').textContent).not.toContain('Archived medicine');
    expect($('stock-list').textContent).not.toContain('Archived medicine');
    window.BasaCareUI.applyTemplate(window.BasaCareUI.TEMPLATES[0]);
    expect(window.state.routines.some((routine) => routine.template === 'discharge-0' && !routine.archived && !routine.endDate)).toBe(true);
  });
});

describe('refills, expiry and reports', () => {
  test('clinical reports omit profile identity and facts instead of associating unscoped records', () => {
    loadPage();
    window.state.parentProfile = { name: 'Asha', dob: '1980-01-01', blood: 'O+', conditions: 'Asthma', allergies: 'Peanuts', doctor: 'Dr One' };
    $('btn-report-visit').click();
    expect($('report-preview').textContent).not.toContain('Asha');
    expect($('report-preview').textContent).not.toContain('Asthma');
    expect($('report-preview').textContent).not.toContain('Peanuts');
  });

  test('stock falls with each ticked dose and warns when low', () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 9, 1, 9, 0));
    loadPage();
    $('stock-routine').value = '1';
    $('stock-count').value = '9';
    submit('stock-form');
    expect($('stock-list').textContent).toContain('9 left, enough for 9 days');
    expect($('care-alerts-card').classList.contains('hidden')).toBe(true);
    jest.setSystemTime(new Date(2026, 9, 1, 9, 5));
    window.toggleRoutineComplete(1);
    expect($('stock-list').textContent).toContain('8 left, enough for 8 days');
    window.state.medStock['1'].count = 3;
    window.updateUI();
    expect($('care-alerts-list').textContent).toContain('2 left, enough for 2 days');
  });

  test('expiring vault records are flagged', () => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 9, 1, 9, 0));
    loadPage();
    window.state.vaultDocs.push({ id: 5, title: 'Insurance', category: 'Insurance', size: '1 MB', date: '2026-01-01', expiry: '2026-10-11' });
    window.updateUI();
    expect($('care-alerts-list').textContent).toContain('Insurance expires on 2026-10-11');
    expect($('vault-grid').textContent).toContain('2026-10-11');
  });

  test('the doctor report leaves out sample and simulated readings', () => {
    loadPage();
    const date = window.BasaCare.wallClock(new Date()).date;
    window.state.vitals = window.state.vitals.concat([
      { date, systolic: 199, diastolic: 99, pulse: 99, glucose: 99, temp: 39, source: 'Garmin (simulated)' },
      { date, systolic: 131, diastolic: 84, pulse: 70, glucose: null, temp: null }
    ]);
    $('btn-report-visit').click();
    const text = $('report-preview').textContent;
    expect(text).toContain('131');
    expect(text).not.toContain('199');
    expect(text).toContain('Left out: 6 sample or simulated readings.');
    expect(text).toContain('Amlodipine (Blood Pressure) (Sample)');
  });

  test('printing hides the dashboard around an open report only', () => {
    loadPage();
    window.dispatchEvent(new Event('beforeprint'));
    expect(document.querySelectorAll('.print-hidden:not([data-print-hidden])')).toHaveLength(0);
    window.switchTab('reports');
    $('btn-report-week').click();
    expect($('report-preview').querySelectorAll('tbody tr')).toHaveLength(7);
    window.dispatchEvent(new Event('beforeprint'));
    expect(document.querySelector('header').classList.contains('print-hidden')).toBe(true);
    expect($('report-card').classList.contains('print-hidden')).toBe(false);
    window.dispatchEvent(new Event('afterprint'));
    expect(document.querySelector('header').classList.contains('print-hidden')).toBe(false);
  });
});

describe('backup', () => {
  test('combining keeps records of both sides and never loses a tick', () => {
    loadPage();
    const theirs = JSON.parse(JSON.stringify(window.buildBackup()));
    theirs.data.careNotes.push({ id: 77, author: 'Ravi', timestamp: '2026-09-01T00:00:00.000Z', text: 'from Ravi' });
    window.toggleRoutineComplete(1);
    window.mergeBackup(theirs);
    expect(window.state.routines[0].completed).toBe(true);
    expect(window.state.careNotes.some((n) => n.text === 'from Ravi')).toBe(true);
    expect(window.state.routines).toHaveLength(3);
  });

  test('an encrypted file is opened with the right passphrase only', async () => {
    loadPage();
    window.state.careNotes = [{ id: 1, author: 'Asha', timestamp: '2026-10-01T00:00:00.000Z', text: 'secret note' }];
    const file = await window.BasaCare.encryptBackup(window.buildBackup(), 'correct horse');
    expect(JSON.stringify(file)).not.toContain('secret note');
    window.localStorage.clear();
    loadPage();
    window.BasaCareUI.openEncryptedBackup(file);
    $('restore-passphrase').value = 'wrong horse';
    submit('restore-form');
    await waitFor(() => $('restore-status').textContent.includes('Wrong passphrase'));
    expect(window.state.careNotes).toHaveLength(2);
    $('restore-passphrase').value = 'correct horse';
    submit('restore-form');
    await waitFor(() => $('restore-status').textContent === 'Backup restored onto this device.');
    expect(window.state.careNotes[0].text).toBe('secret note');
  }, 20000);
});

describe('app lock', () => {
  test('checks the WebAuthn platform authenticator availability method', async () => {
    const availability = jest.fn(() => Promise.resolve(true));
    window.PublicKeyCredential = { isUserVerifyingPlatformAuthenticatorAvailable: availability };
    loadPage();
    window.localStorage.setItem('basa-device-lock', JSON.stringify({ salt: [1], hash: [2] }));
    window.BasaCareUI.render();
    await flush();
    expect(availability).toHaveBeenCalled();
    delete window.PublicKeyCredential;
  });

  test('locks before the app starts and waits after repeated wrong PINs', async () => {
    loadPage();
    expect(document.body.classList.contains('app-locked')).toBe(false);
    $('lock-pin').value = '2468';
    $('lock-pin-repeat').value = '2468';
    submit('lock-form');
    await waitFor(() => $('lock-status').textContent === 'App lock is on.');
    expect(window.localStorage.getItem('basa-device-lock')).not.toContain('2468');
    expect(JSON.stringify(window.buildBackup())).not.toContain('basa-device-lock');

    loadPage();
    expect(document.body.classList.contains('app-locked')).toBe(true);
    window.localStorage.setItem('basa-device-lock-fails', JSON.stringify({ count: 4, until: 0 }));
    $('unlock-pin').value = '1111';
    submit('unlock-form');
    await waitFor(() => $('unlock-status').textContent === 'Wrong PIN.');
    $('unlock-pin').value = '2468';
    submit('unlock-form');
    await waitFor(() => $('unlock-status').textContent.includes('Too many attempts'));
    expect(document.body.classList.contains('app-locked')).toBe(true);

    window.localStorage.removeItem('basa-device-lock-fails');
    $('unlock-pin').value = '2468';
    submit('unlock-form');
    await waitFor(() => !document.body.classList.contains('app-locked'));
  }, 20000);
});

describe('reminders', () => {
  function allowNotifications() {
    const shown = [];
    window.Notification = Object.assign(function Notification() {}, { permission: 'granted', requestPermission: jest.fn(() => Promise.resolve('granted')) });
    const registration = { active: {}, showNotification: jest.fn((title) => { shown.push(title); return Promise.resolve(); }), unregister: jest.fn(() => Promise.resolve(true)) };
    Object.defineProperty(window.navigator, 'serviceWorker', {
      configurable: true,
      value: { register: jest.fn(() => Promise.resolve(registration)), getRegistration: () => Promise.resolve(registration), ready: Promise.resolve(registration) }
    });
    return { shown, registration };
  }

  test('nothing is registered or requested until someone opts in', async () => {
    allowNotifications();
    loadPage();
    await flush();
    expect(window.Notification.requestPermission).not.toHaveBeenCalled();
    expect(window.navigator.serviceWorker.register).not.toHaveBeenCalled();
    expect(window.fetch.mock.calls.every(([url]) => String(url).includes('ipapi.co'))).toBe(true);
    expect(window.BasaCareUI.checkReminders()).toEqual([]);
  });

  test('without a server the open page reminds once and escalates once to the named contact', async () => {
    const { shown } = allowNotifications();
    window.localStorage.setItem('basa-device-person', JSON.stringify('Asha'));
    window.localStorage.setItem('basa-notifications', JSON.stringify({ mode: 'page', reminders: true, escalations: true }));
    loadPage();
    window.state.careSettings = { escalation: true, contact: 'asha', graceMinutes: 30, timeZone: '' };
    const at = (minutes) => new Date(2026, 9, 1, 8, minutes);
    const kinds = (minutes) => window.BasaCareUI.checkReminders(at(minutes)).map((item) => item.kind);
    expect([kinds(1), kinds(2), kinds(31), kinds(32)]).toEqual([['reminder'], [], ['missed'], []]);
    await flush();
    expect(shown).toEqual(['Time for Amlodipine (Blood Pressure)', 'Missed dose: Amlodipine (Blood Pressure)']);
  });

  test('first-time opt-in remains on even though notification settings start off', async () => {
    const { registration } = allowNotifications();
    const subscription = { endpoint: 'https://push.example/first', toJSON: () => ({ endpoint: 'https://push.example/first' }), unsubscribe: jest.fn(() => Promise.resolve(true)) };
    registration.pushManager = { subscribe: jest.fn(() => Promise.resolve(subscription)), getSubscription: () => Promise.resolve(subscription) };
    window.PushManager = function PushManager() {};
    window.localStorage.setItem('basa-device-person', JSON.stringify('Asha'));
    loadPage();
    $('notify-reminders').checked = false;
    $('notify-escalations').checked = true;
    const request = jest.fn((url) => Promise.resolve({ ok: true, json: async () => (url === 'push' ? { publicKey: 'AQAB', contacts: [] } : {}) }));
    window.BasaDB = { request, get: (key, fallback) => fallback, set: () => Promise.resolve(), getString: (key, fallback) => fallback, setString: () => {} };
    $('btn-notify-on').click();
    await waitFor(() => $('notify-status').textContent === 'Reminders are on.');
    const saved = JSON.parse(window.localStorage.getItem('basa-notifications'));
    expect(saved).toEqual(expect.objectContaining({
      mode: 'push',
      endpoint: 'https://push.example/first',
      reminders: false,
      escalations: true
    }));
    expect(request).toHaveBeenCalledWith('push/subscription', expect.objectContaining({ method: 'PUT' }));
    delete window.PushManager;
  });

  test('refreshing an opted-in subscription does not delete the live endpoint', async () => {
    const { registration } = allowNotifications();
    const subscription = { endpoint: 'https://push.example/live', toJSON: () => ({ endpoint: 'https://push.example/live' }), unsubscribe: jest.fn(() => Promise.resolve(true)) };
    registration.pushManager = { subscribe: jest.fn(() => Promise.resolve(subscription)), getSubscription: () => Promise.resolve(subscription) };
    window.PushManager = function PushManager() {};
    window.localStorage.setItem('basa-notifications', JSON.stringify({ mode: 'push', reminders: true, escalations: false, endpoint: subscription.endpoint }));
    loadPage();
    const request = jest.fn((url) => Promise.resolve({ ok: true, json: async () => (url === 'push' ? { publicKey: 'AQAB', contacts: [] } : {}) }));
    window.BasaDB = { request, get: (key, fallback) => fallback, set: () => Promise.resolve(), getString: (key, fallback) => fallback, setString: () => {} };
    window.dispatchEvent(new Event('online'));
    await flush();
    expect(request.mock.calls.filter(([url, options]) => url === 'push/subscription' && options.method === 'DELETE')).toHaveLength(0);
    expect(request).toHaveBeenCalledWith('push/subscription', expect.objectContaining({ method: 'PUT' }));
    delete window.PushManager;
  });

  test('overlapping reminder preference changes coalesce into the newest PUT', async () => {
    const { registration } = allowNotifications();
    const subscription = { endpoint: 'https://push.example/coalesce', toJSON: () => ({ endpoint: 'https://push.example/coalesce' }), unsubscribe: jest.fn(() => Promise.resolve(true)) };
    registration.pushManager = { subscribe: jest.fn(() => Promise.resolve(subscription)), getSubscription: () => Promise.resolve(subscription) };
    window.PushManager = function PushManager() {};
    loadPage();
    window.localStorage.setItem('basa-notifications', JSON.stringify({
      mode: 'push', reminders: true, escalations: false, endpoint: subscription.endpoint
    }));
    let resolveFirst;
    let firstPut = true;
    const request = jest.fn((url, options) => {
      if (url === 'push') return Promise.resolve({ ok: true, json: async () => ({ publicKey: 'AQAB', contacts: [] }) });
      if (url === 'push/subscription' && options.method === 'PUT') {
        if (firstPut) {
          firstPut = false;
          return new Promise((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    });
    window.BasaDB = { request, get: (key, fallback) => fallback, set: () => Promise.resolve(), getString: (key, fallback) => fallback, setString: () => {} };

    $('notify-reminders').checked = false;
    $('notify-reminders').dispatchEvent(new Event('change'));
    window.dispatchEvent(new Event('online'));
    await waitFor(() => typeof resolveFirst === 'function');
    $('notify-reminders').checked = true;
    $('notify-escalations').checked = true;
    $('notify-reminders').dispatchEvent(new Event('change'));
    $('notify-escalations').dispatchEvent(new Event('change'));
    window.dispatchEvent(new Event('online'));
    resolveFirst({ ok: true });

    await waitFor(() => {
      const puts = request.mock.calls.filter(([url, options]) => url === 'push/subscription' && options.method === 'PUT');
      return puts.some(([, options]) => options.body.reminders === true && options.body.escalations === true);
    });
    const puts = request.mock.calls.filter(([url, options]) => url === 'push/subscription' && options.method === 'PUT');
    expect(puts.at(-1)[1].body).toEqual(expect.objectContaining({ reminders: true, escalations: true }));
    expect(JSON.parse(window.localStorage.getItem('basa-notifications'))).toEqual(expect.objectContaining({ reminders: true, escalations: true }));
    delete window.PushManager;
  });

  test('page mode retries push subscription after reconnect and token unlock', async () => {
    const { registration } = allowNotifications();
    const subscription = { endpoint: 'https://push.example/retry', toJSON: () => ({ endpoint: 'https://push.example/retry' }), unsubscribe: jest.fn(() => Promise.resolve(true)) };
    registration.pushManager = { subscribe: jest.fn(() => Promise.resolve(subscription)), getSubscription: () => Promise.resolve(subscription) };
    window.PushManager = function PushManager() {};
    window.localStorage.setItem('basa-notifications', JSON.stringify({
      mode: 'page', reminders: true, escalations: false, endpoint: null
    }));
    let pushAvailable = false;
    const request = jest.fn((url) => {
      if (url === 'push') return Promise.resolve(pushAvailable
        ? { ok: true, json: async () => ({ publicKey: 'AQAB', contacts: [] }) }
        : { ok: false });
      return Promise.resolve({ ok: true });
    });
    loadPage();
    window.BasaDB = { request, get: (key, fallback) => fallback, set: () => Promise.resolve(), getString: (key, fallback) => fallback, setString: () => {} };
    await flush();
    expect(JSON.parse(window.localStorage.getItem('basa-notifications')).mode).toBe('page');

    pushAvailable = true;
    window.dispatchEvent(new Event('online'));
    await waitFor(() => JSON.parse(window.localStorage.getItem('basa-notifications')).mode === 'push');

    window.localStorage.setItem('basa-notifications', JSON.stringify({
      mode: 'page', reminders: false, escalations: true, endpoint: null
    }));
    pushAvailable = false;
    window.dispatchEvent(new Event('basa-token-unlocked'));
    await flush();
    pushAvailable = true;
    window.dispatchEvent(new Event('basa-token-unlocked'));
    await waitFor(() => JSON.parse(window.localStorage.getItem('basa-notifications')).mode === 'push');
    expect(request).toHaveBeenCalledWith('push/subscription', expect.objectContaining({
      method: 'PUT',
      body: expect.objectContaining({ reminders: false, escalations: true })
    }));
    delete window.PushManager;
  });

  test('turning off while subscription PUT is in flight still deletes the returned endpoint', async () => {
    const { registration } = allowNotifications();
    const subscription = { endpoint: 'https://push.example/race', toJSON: () => ({ endpoint: 'https://push.example/race' }), unsubscribe: jest.fn(() => Promise.resolve(true)) };
    registration.pushManager = { subscribe: jest.fn(() => Promise.resolve(subscription)), getSubscription: () => Promise.resolve(subscription) };
    window.PushManager = function PushManager() {};
    loadPage();
    let resolvePut;
    const request = jest.fn((url, options) => {
      if (url === 'push') return Promise.resolve({ ok: true, json: async () => ({ publicKey: 'AQAB', contacts: [] }) });
      if (url === 'push/subscription' && options.method === 'PUT') return new Promise((resolve) => { resolvePut = resolve; });
      return Promise.resolve({ ok: true });
    });
    window.BasaDB = { request, get: (key, fallback) => fallback, set: () => Promise.resolve(), getString: (key, fallback) => fallback, setString: () => {} };
    $('btn-notify-on').click();
    await waitFor(() => typeof resolvePut === 'function');
    $('btn-notify-off').click();
    resolvePut({ ok: true });
    await waitFor(() => JSON.parse(window.localStorage.getItem('basa-notifications')).mode === 'off');
    await waitFor(() => request.mock.calls.some(([url, options]) => url === 'push/subscription' && options.method === 'DELETE'));
    expect(request).toHaveBeenCalledWith('push/subscription', { method: 'DELETE', body: { endpoint: subscription.endpoint } });
    delete window.PushManager;
  });

  test('a failed pending delete retries after reconnect and token unlock', async () => {
    const { registration } = allowNotifications();
    window.localStorage.setItem('basa-notifications', JSON.stringify({
      mode: 'off', reminders: true, escalations: false, endpoint: null,
      pendingDeleteEndpoint: 'https://push.example/pending',
      pendingDeleteEndpoints: ['https://push.example/pending']
    }));
    loadPage();
    let deleteAttempts = 0;
    const request = jest.fn((url, options) => {
      if (url === 'push/subscription' && options.method === 'DELETE') {
        deleteAttempts += 1;
        return Promise.resolve({ ok: deleteAttempts > 1 });
      }
      if (url === 'push') return Promise.resolve({ ok: true, json: async () => ({ publicKey: 'AQAB', contacts: [] }) });
      return Promise.resolve({ ok: true });
    });
    window.BasaDB = { request, get: (key, fallback) => fallback, set: () => Promise.resolve(), getString: (key, fallback) => fallback, setString: () => {} };
    window.dispatchEvent(new Event('online'));
    await waitFor(() => deleteAttempts === 1);
    expect(JSON.parse(window.localStorage.getItem('basa-notifications')).pendingDeleteEndpoints).toContain('https://push.example/pending');
    window.dispatchEvent(new Event('online'));
    await waitFor(() => deleteAttempts === 2);
    await waitFor(() => !JSON.parse(window.localStorage.getItem('basa-notifications')).pendingDeleteEndpoints.length);
    window.dispatchEvent(new Event('basa-token-unlocked'));
    await flush();
  });

  test('turning on with a push server registers this device, turning off removes it', async () => {
    const { registration } = allowNotifications();
    const subscription = { endpoint: 'https://push.example/1', toJSON: () => ({ endpoint: 'https://push.example/1', keys: {} }), unsubscribe: jest.fn(() => Promise.resolve(true)) };
    registration.pushManager = { subscribe: jest.fn(() => Promise.resolve(subscription)), getSubscription: () => Promise.resolve(subscription) };
    window.PushManager = function PushManager() {};
    loadPage();
    const request = jest.fn((url) => Promise.resolve({ ok: true, json: async () => (url === 'push' ? { publicKey: 'AQAB', contacts: [] } : {}) }));
    window.BasaDB = { request, get: (key, fallback) => fallback, set: () => Promise.resolve(), getString: (key, fallback) => fallback, setString: () => {} };
    $('btn-notify-on').click();
    await waitFor(() => $('notify-status').textContent === 'Reminders are on.');
    expect(request).toHaveBeenCalledWith('push/subscription', expect.objectContaining({ method: 'PUT', body: expect.objectContaining({ reminders: true, escalations: false, language: 'en' }) }));
    expect(JSON.parse(window.localStorage.getItem('basa-notifications')).mode).toBe('push');
    $('btn-notify-off').click();
    await waitFor(() => registration.unregister.mock.calls.length > 0);
    expect(request).toHaveBeenCalledWith('push/subscription', { method: 'DELETE', body: { endpoint: 'https://push.example/1' } });
    expect(subscription.unsubscribe).toHaveBeenCalled();
    delete window.PushManager;
  });
});

describe('simulated data and languages', () => {
  test('a wearable sync never overwrites a typed reading', () => {
    loadPage();
    const date = new Date().toISOString().split('T')[0];
    window.state.vitals.push({ date, systolic: 150, diastolic: 95, pulse: 88, glucose: 140, temp: 37 });
    window.toggleWearableConnection('garmin');
    window.syncWearables();
    expect(window.state.vitals.find((v) => v.date === date && !v.source)).toMatchObject({ systolic: 150, pulse: 88 });
    expect($('ov-vitals-simulated').classList.contains('hidden')).toBe(false);
    expect(window.state.careNotes[0].text).toContain('[Simulated]');
  });

  test('every place that shows made-up data is labelled', () => {
    loadPage();
    const labelled = (id) => /simulated/i.test($(id).textContent);
    window.renderWearables();
    ['panel-geofence', 'panel-wellness', 'ambient-alert-badge', 'wearables-list', 'flash-emergency-banner'].forEach((id) => {
      expect([id, labelled(id)]).toEqual([id, true]);
    });
    $('voice-input').value = 'home check';
    window.triggerVoiceCommandSim();
    expect(document.body.textContent).toContain('[Simulated] Ambient Smart Telemetry');
  });

  test.each(['hi', 'bn'])('the new tabs are translated to %s', (language) => {
    loadPage();
    window.setLanguage(language);
    const words = window.BASA_TRANSLATIONS[language];
    expect($('panel-circle').textContent).toContain(words['Help Requests']);
    expect($('request-list').textContent).toBe(words['No help requests yet.']);
    expect($('journal-mood').options[1].textContent).toBe(words['Very good']);
    window.setLanguage('en');
    expect($('journal-mood').options[1].textContent).toBe('Very good');
    expect($('panel-circle').textContent).toContain('Help Requests');
  });
});
