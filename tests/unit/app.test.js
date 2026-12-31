const fs = require('fs');
const path = require('path');
const vm = require('vm');

describe('Basa Dashboard Unit Tests', () => {
  beforeEach(() => {
    // Clear Jest module cache
    jest.resetModules();

    // 1. Setup DOM from index.html
    const htmlPath = path.resolve(__dirname, '../../index.html');
    const htmlText = fs.readFileSync(htmlPath, 'utf8');
    document.documentElement.innerHTML = htmlText;

    // 2. Clear localStorage and window properties to ensure 100% test isolation
    window.localStorage.clear();
    const props = [
      'state', 'switchTab', 'setViewMode', 'triggerEmergency', 
      'resolveEmergency', 'toggleRoutineComplete', 'deleteVital', 
      'renderVitalsChart', 'setIoTMode', 'initMemoryGame', 
      'handleMemoryFlip', 'triggerVoiceCommandSim', 'updateUI',
      'toggleWearableConnection', 'syncWearables', 'renderWearables',
      'setLanguage', 'translateDocument', 'applyTheme', 'toggleTheme',
      'BASA_LANGUAGES', 'BASA_TRANSLATIONS'
    ];
    props.forEach(prop => {
      delete window[prop];
    });

    window.BasaCare = require('../../care.js');

    // 3. Mock unsupported browser APIs in JSDOM
    window.scrollTo = jest.fn();
    window.alert = jest.fn();
    
    // Mock files property on HTMLInputElement
    Object.defineProperty(HTMLInputElement.prototype, 'files', {
      get: function() { return this._files || []; },
      set: function(val) { this._files = val; },
      configurable: true
    });

    // Mock AudioContext
    const mockOscillator = {
      connect: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      type: 'sawtooth',
      frequency: { setValueAtTime: jest.fn() },
    };

    const mockGainNode = {
      connect: jest.fn(),
      gain: { setValueAtTime: jest.fn() },
    };

    const mockAudioContext = jest.fn().mockImplementation(() => ({
      createOscillator: jest.fn().mockReturnValue(mockOscillator),
      createGain: jest.fn().mockReturnValue(mockGainNode),
      destination: {},
      currentTime: 0,
    }));

    window.AudioContext = mockAudioContext;
    window.webkitAudioContext = mockAudioContext;
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  test('initial state and DOM elements loaded correctly', () => {
    require('../../app.js');

    expect(window.state).toBeDefined();
    expect(window.state.viewMode).toBe('child');
    expect(window.state.activeTab).toBe('overview');
    expect(document.getElementById('parent-status-text').textContent).toContain('Safe at Home');
    expect(document.getElementById('btn-quick-sos')).not.toBeNull();
  });

  test('persists undated legacy completions once, even without later edits', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-05-01T10:00:00Z'));
    const routines = [
      { id: 1, name: 'Legacy pill', time: '08:00', category: 'medication', completed: true, completedTime: '08:05' },
      { id: 2, name: 'Undone pill', time: '08:00', category: 'medication', completed: true, completedTime: '08:05' },
      { id: 3, name: 'Pending pill', time: '08:00', category: 'medication', completed: false }
    ];
    localStorage.setItem('basa_routines', JSON.stringify(routines));
    localStorage.setItem('basa_careSettings', JSON.stringify({ timeZone: 'UTC' }));
    localStorage.setItem('basa_emergencyLocation', JSON.stringify({ countryCode: 'US', source: 'manual' }));
    localStorage.setItem('basa_doseLog', JSON.stringify({
      '2026-05-01|2': { takes: {}, undone: {} }
    }));

    require('../../app.js');
    let saved = JSON.parse(localStorage.getItem('basa_routines'));
    expect(saved[0]).toMatchObject({ completed: true, completedOn: '2026-05-01' });
    expect(saved[1].completed).toBe(false);
    expect(saved[2].completed).toBe(false);

    window.updateUI();
    expect(JSON.parse(localStorage.getItem('basa_routines'))).toEqual(saved);

    jest.setSystemTime(new Date('2026-05-02T10:00:00Z'));
    jest.resetModules();
    require('../../app.js');
    expect(window.state.routines.every(routine => !routine.completed)).toBe(true);
    expect(window.getDueReminders().overdue.some(reminder => reminder.id === 1)).toBe(true);
    saved = JSON.parse(localStorage.getItem('basa_routines'));
    expect(saved[0].completedOn).toBe('2026-05-01');
  });

  test.each([1, 2])('two live tabs reconcile concurrent dose-log writes for routine %i', (otherRoutineId) => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-16T13:00:00Z'));
    const values = new Map([
      ['basa_careSettings', JSON.stringify({ timeZone: 'UTC' })]
    ]);
    const tabs = [];
    const events = [];
    const writes = [];
    const appSource = fs.readFileSync(path.resolve(__dirname, '../../app.js'), 'utf8');
    const careSource = fs.readFileSync(path.resolve(__dirname, '../../care.js'), 'utf8');
    const html = fs.readFileSync(path.resolve(__dirname, '../../index.html'), 'utf8');
    const openTab = () => {
      const eventTarget = new EventTarget();
      const tabDocument = document.implementation.createHTMLDocument();
      tabDocument.documentElement.innerHTML = html;
      const tab = {
        document: tabDocument,
        Date,
        NodeFilter,
        console,
        Event,
        scrollTo: jest.fn(),
        setTimeout: jest.fn(),
        clearTimeout: jest.fn(),
        setInterval: jest.fn(),
        clearInterval: jest.fn(),
        addEventListener: eventTarget.addEventListener.bind(eventTarget),
        removeEventListener: eventTarget.removeEventListener.bind(eventTarget),
        dispatchEvent: eventTarget.dispatchEvent.bind(eventTarget)
      };
      tab.window = tab;
      tab.localStorage = {
        staleDoseRead: false,
        getItem(key) {
          if (key === 'basa_doseLog' && this.staleDoseRead) {
            this.staleDoseRead = false;
            return '{}';
          }
          return values.has(key) ? values.get(key) : null;
        },
        setItem(key, value) {
          const oldValue = values.get(key) || null;
          const newValue = String(value);
          values.set(key, newValue);
          if (key === 'basa_doseLog' && oldValue !== newValue) {
            writes.push(newValue);
            tabs.filter(other => other !== tab).forEach(target => {
              events.push({ target, oldValue, newValue });
            });
          }
        }
      };
      vm.runInNewContext(`${careSource}\n${appSource}`, tab);
      tabs.push(tab);
      return tab;
    };
    const tabA = openTab();
    const tabB = openTab();
    events.length = 0;
    writes.length = 0;
    expect(tabA.state).not.toBe(tabB.state);
    expect(tabA.document).not.toBe(tabB.document);
    expect(tabA.BasaDB).toBeUndefined();
    expect(tabB.BasaDB).toBeUndefined();

    // Both tabs read the pre-write snapshot before either receives a storage event.
    tabA.localStorage.staleDoseRead = true;
    tabB.localStorage.staleDoseRead = true;
    tabA.toggleRoutineComplete(1);
    tabB.toggleRoutineComplete(otherRoutineId);
    const care = tabA.BasaCare;
    const expected = care.mergeCollection('doseLog', tabA.state.doseLog, tabB.state.doseLog);
    expect(care.serialise(JSON.parse(values.get('basa_doseLog')))).not.toBe(care.serialise(expected));

    let delivered = 0;
    while (events.length && delivered < 20) {
      const { target, oldValue, newValue } = events.shift();
      target.dispatchEvent(new StorageEvent('storage', { key: 'basa_doseLog', oldValue, newValue }));
      delivered++;
    }
    expect(events).toHaveLength(0);
    expect(care.serialise(JSON.parse(values.get('basa_doseLog')))).toBe(care.serialise(expected));
    for (const tab of tabs) {
      expect(care.serialise(tab.state.doseLog)).toBe(care.serialise(expected));
      for (const id of new Set([1, otherRoutineId])) {
        const routine = tab.state.routines.find(item => item.id === id);
        expect(routine.completed).toBe(true);
        expect(tab.document.getElementById('scheduler-history-log').textContent).toContain(routine.name);
      }
    }
    if (otherRoutineId === 1) {
      expect(Object.keys(expected['2026-09-16|1'].takes)).toHaveLength(2);
    }

    const settledWrites = writes.length;
    tabs.forEach(tab => tab.dispatchEvent(new StorageEvent('storage', {
      key: 'basa_doseLog', newValue: JSON.stringify(expected)
    })));
    expect(writes).toHaveLength(settledWrites);
    expect(events).toHaveLength(0);
  });

  test('loads state from localStorage if available', () => {
    const customRoutines = [{ id: 99, name: "Test Medication", time: "09:00", category: "medication", dosage: "1 pill", completed: false }];
    const customVitals = [{ date: "2026-08-22", systolic: 120, diastolic: 80, pulse: 70, glucose: 90, temp: 36.6 }];
    const customEvents = [{ id: 99, name: "Test Event", assignee: "Charles", date: "2026-08-27", category: "Medical" }];
    const customNotes = [{ id: 99, author: "Charles", timestamp: "2026-08-26T10:15:00.000Z", text: "Test Note" }];
    const customDocs = [{ id: 99, title: "Test Doc", category: "Prescription", size: "1.0 MB", date: "2026-08-16" }];
    const customGeoLogs = [{ time: "12:00", event: "Custom Geo Log" }];

    window.localStorage.setItem('basa_routines', JSON.stringify(customRoutines));
    window.localStorage.setItem('basa_vitals', JSON.stringify(customVitals));
    window.localStorage.setItem('basa_careEvents', JSON.stringify(customEvents));
    window.localStorage.setItem('basa_careNotes', JSON.stringify(customNotes));
    window.localStorage.setItem('basa_vaultDocs', JSON.stringify(customDocs));
    window.localStorage.setItem('basa_isEmergency', 'true');
    window.localStorage.setItem('basa_emergencyLog', JSON.stringify([{ time: "10:00", date: "2026-08-26", gps: "Custom GPS", details: "Panic" }]));
    window.localStorage.setItem('basa_geofence_radius', '150');
    window.localStorage.setItem('basa_parentX', '220');
    window.localStorage.setItem('basa_parentY', '160');
    window.localStorage.setItem('basa_geofence_logs', JSON.stringify(customGeoLogs));
    window.localStorage.setItem('basa_viewMode', 'parent');
    window.localStorage.setItem('basa_iotMode', 'anomaly');

    // Run app.js to reload state from populated localStorage
    require('../../app.js');

    expect(window.state.routines[0].id).toBe(99);
    expect(window.state.vitals[0].systolic).toBe(120);
    expect(window.state.careEvents[0].id).toBe(99);
    expect(window.state.careNotes[0].id).toBe(99);
    expect(window.state.vaultDocs[0].id).toBe(99);
    expect(window.state.isEmergency).toBe(true);
    expect(window.state.geofence.radius).toBe(150);
    expect(window.state.geofence.parentX).toBe(220);
    expect(window.state.geofence.parentY).toBe(160);
    expect(window.state.geofence.logs[0].event).toBe("Custom Geo Log");
    expect(window.state.viewMode).toBe('parent');
    expect(window.state.iotMode).toBe('anomaly');
  });

  test('sample vital labels use a snapshot independent of the live readings', () => {
    require('../../app.js');

    window.state.vitals[0].systolic = 999;
    window.updateUI();

    const rows = [...document.querySelectorAll('#vitals-history-tbody tr')];
    expect(rows[0].textContent).not.toContain('Sample');
    expect(rows[1].textContent).toContain('Sample');
  });

  test('tab switching logic works', () => {
    require('../../app.js');

    // Switch via button click
    const schedulerBtn = document.querySelector('.tab-btn[data-tab="scheduler"]');
    schedulerBtn.click();
    expect(window.state.activeTab).toBe('scheduler');
    expect(document.getElementById('panel-scheduler').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('panel-overview').classList.contains('hidden')).toBe(true);

    // Switch to vitals triggers chart render
    const vitalsBtn = document.querySelector('.tab-btn[data-tab="vitals"]');
    vitalsBtn.click();
    expect(window.state.activeTab).toBe('vitals');
    expect(document.getElementById('vitals-svg-canvas').innerHTML).not.toBe('');

    // Call switchTab with non-existent tab to test false branch
    window.switchTab('nonexistent');
    expect(window.state.activeTab).toBe('nonexistent');
  });

  test('view mode setting changes classes and visibility', () => {
    require('../../app.js');

    // Switch to parent view
    document.getElementById('btn-view-parent').click();
    expect(window.state.viewMode).toBe('parent');
    expect(document.body.classList.contains('parent-mode')).toBe(true);
    expect(document.getElementById('parent-view-banner').classList.contains('hidden')).toBe(false);

    // Switch back to child view
    document.getElementById('btn-view-child').click();
    expect(window.state.viewMode).toBe('child');
    expect(document.body.classList.contains('parent-mode')).toBe(false);
    expect(document.getElementById('parent-view-banner').classList.contains('hidden')).toBe(true);

    // Switch to child view using back button
    document.getElementById('btn-view-parent').click();
    document.getElementById('btn-back-to-child').click();
    expect(window.state.viewMode).toBe('child');
  });

  test('emergency triggering and resolving', () => {
    require('../../app.js');

    // Trigger SOS via quick SOS
    document.getElementById('btn-quick-sos').click();
    expect(window.state.isEmergency).toBe(true);
    expect(document.getElementById('flash-emergency-banner').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('parent-status-text').textContent).toContain('CRITICAL EMERGENCY!');

    // Resolve SOS
    document.getElementById('btn-resolve-sos').click();
    expect(window.state.isEmergency).toBe(false);
    expect(document.getElementById('flash-emergency-banner').classList.contains('hidden')).toBe(true);
    expect(document.getElementById('parent-status-text').textContent).toContain('Safe at Home');

    // Trigger SOS via dashboard SOS
    document.getElementById('btn-dashboard-sos').click();
    expect(window.state.isEmergency).toBe(true);
  });

  test('playEmergencyBeep handles unsupported AudioContext gracefully', () => {
    const originalAudioContext = window.AudioContext;
    const originalWebkitAudioContext = window.webkitAudioContext;
    delete window.AudioContext;
    delete window.webkitAudioContext;

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    
    require('../../app.js');

    // Trigger SOS which plays emergency beep
    window.triggerEmergency();
    
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("AudioContext block"));
    warnSpy.mockRestore();

    window.AudioContext = originalAudioContext;
    window.webkitAudioContext = originalWebkitAudioContext;
  });

  test('adding a routine works successfully', () => {
    require('../../app.js');

    document.getElementById('routine-name').value = 'Test Routine';
    document.getElementById('routine-time').value = '10:00';
    document.getElementById('routine-category').value = 'therapy';
    document.getElementById('routine-dosage').value = 'Test routine details';

    const form = document.getElementById('routine-form');
    form.dispatchEvent(new Event('submit'));

    const routines = window.state.routines;
    const added = routines.find(r => r.name === 'Test Routine');
    expect(added).toBeDefined();
    expect(added.category).toBe('therapy');
    expect(added.dosage).toBe('Test routine details');
  });

  test('new routines start tomorrow when their scheduled time has passed in the care time zone', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-03-10T18:00:00Z'));
    window.localStorage.setItem('basa_careSettings', JSON.stringify({ timeZone: 'America/Los_Angeles' }));
    require('../../app.js');

    document.getElementById('routine-name').value = 'Past routine';
    document.getElementById('routine-time').value = '10:59';
    document.getElementById('routine-form').dispatchEvent(new Event('submit'));
    const past = window.state.routines.find(r => r.name === 'Past routine');
    expect(past.startDate).toBe('2026-03-11');
    const reminders = window.getDueReminders(new Date('2026-03-10T18:00:00Z'));
    expect(reminders.overdue.some(r => r.id === past.id)).toBe(false);
    expect(reminders.dueSoon.some(r => r.id === past.id)).toBe(false);

    document.getElementById('routine-name').value = 'Upcoming routine';
    document.getElementById('routine-time').value = '12:00';
    document.getElementById('routine-form').dispatchEvent(new Event('submit'));
    const upcoming = window.state.routines.find(r => r.name === 'Upcoming routine');
    expect(upcoming.startDate).toBe('2026-03-10');
  });

  test('removing before the scheduled time archives without counting today and keeps backups', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-16T10:00:00Z'));
    window.localStorage.setItem('basa_careSettings', JSON.stringify({ timeZone: 'UTC' }));
    window.localStorage.setItem('basa_routines', JSON.stringify([
      { id: 77, name: 'Future pill', time: '11:00', category: 'medication', dosage: '1 tab', completed: false, startDate: '2026-09-16' }
    ]));
    require('../../app.js');
    jest.spyOn(window, 'confirm').mockReturnValue(true);

    expect(window.removeRoutine(77)).toBe(true);

    const archived = window.state.routines[0];
    expect(archived).toMatchObject({ archived: true, endDate: '2026-09-15' });
    expect(document.getElementById('scheduler-items-container').textContent).not.toContain('Future pill');
    expect(document.getElementById('overview-routine-list').textContent).not.toContain('Future pill');
    expect(window.getDueReminders(new Date('2026-09-16T10:00:00Z')).overdue).toHaveLength(0);
    expect(window.getDueReminders(new Date('2026-09-16T10:00:00Z')).dueSoon).toHaveLength(0);

    window.toggleRoutineComplete(77);
    expect(archived.completed).toBe(false);
    expect(window.state.doseLog).toEqual({});
    expect(window.buildBackup().data.routines).toContainEqual(expect.objectContaining({
      id: 77, archived: true, endDate: '2026-09-15'
    }));
  });

  test('archiving after a dose keeps the taken dose in history through today', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-16T12:00:00Z'));
    window.localStorage.setItem('basa_careSettings', JSON.stringify({ timeZone: 'UTC' }));
    window.localStorage.setItem('basa_routines', JSON.stringify([
      { id: 78, name: 'Morning pill', time: '08:00', category: 'medication', dosage: '1 tab', completed: false, startDate: '2026-09-01' }
    ]));
    require('../../app.js');
    jest.spyOn(window, 'confirm').mockReturnValue(true);

    window.toggleRoutineComplete(78);
    const doseKey = window.BasaCare.doseKey('2026-09-16', 78);
    expect(window.state.doseLog[doseKey]).toBeDefined();
    expect(window.removeRoutine(78)).toBe(true);

    expect(window.state.routines[0]).toMatchObject({ archived: true, endDate: '2026-09-16', completed: true });
    expect(window.state.doseLog[doseKey]).toBeDefined();
    expect(window.buildBackup().data.routines).toContainEqual(expect.objectContaining({
      id: 78, archived: true, endDate: '2026-09-16'
    }));
  });

  test('toggling routine completion', () => {
    require('../../app.js');

    const initialRoutine = window.state.routines[0];
    expect(initialRoutine.completed).toBe(false);

    // Complete routine
    window.toggleRoutineComplete(initialRoutine.id);
    expect(initialRoutine.completed).toBe(true);
    expect(initialRoutine.completedTime).toBeDefined();

    // Undo completion
    window.toggleRoutineComplete(initialRoutine.id);
    expect(initialRoutine.completed).toBe(false);
  });

  test('adding and deleting vitals logs', () => {
    require('../../app.js');

    document.getElementById('vital-systolic').value = '130';
    document.getElementById('vital-diastolic').value = '85';
    document.getElementById('vital-pulse').value = '75';
    document.getElementById('vital-glucose').value = '100';
    document.getElementById('vital-temp').value = '36.8';

    const form = document.getElementById('vitals-form');
    form.dispatchEvent(new Event('submit'));

    const vitals = window.state.vitals;
    expect(vitals.length).toBeGreaterThan(0);
    const added = vitals[vitals.length - 1];
    expect(added.systolic).toBe(130);
    expect(added.glucose).toBe(100);

    // Delete vitals log
    const initialLength = vitals.length;
    window.deleteVital(initialLength - 1);
    expect(window.state.vitals.length).toBe(initialLength - 1);
  });

  test('adding care events (appointments)', () => {
    require('../../app.js');

    document.getElementById('event-name').value = 'Clinic Visit';
    document.getElementById('event-assignee').value = 'Emma (Professional Caregiver)';
    document.getElementById('event-date').value = '2026-08-30';
    document.getElementById('event-category').value = 'Visit';

    const form = document.getElementById('careteam-event-form');
    form.dispatchEvent(new Event('submit'));

    const events = window.state.careEvents;
    const added = events.find(e => e.name === 'Clinic Visit');
    expect(added).toBeDefined();
    expect(added.category).toBe('Visit');
  });

  test('adding caregiver notes', () => {
    require('../../app.js');

    document.getElementById('note-text').value = 'Everything went fine today';

    const form = document.getElementById('careteam-note-form');
    form.dispatchEvent(new Event('submit'));

    const notes = window.state.careNotes;
    expect(notes[0].text).toBe('Everything went fine today');
  });

  test('medical vault file select and upload', () => {
    require('../../app.js');

    const fileInput = document.getElementById('vault-file-input');
    const label = document.getElementById('vault-file-label');

    // Trigger change with no file
    fileInput.dispatchEvent(new Event('change'));
    expect(label.textContent).toBe('Click to select record (PDF/Img)');

    // Trigger change with a mocked file
    const file = new File(['hello'], 'clinical_report.pdf', { type: 'application/pdf' });
    fileInput.files = [file];
    fileInput.dispatchEvent(new Event('change'));
    expect(label.textContent).toBe('clinical_report.pdf');

    // Submit upload form
    document.getElementById('vault-title').value = 'Cardiac Report';
    document.getElementById('vault-category').value = 'Lab Report';

    const form = document.getElementById('vault-upload-form');
    form.dispatchEvent(new Event('submit'));

    const docs = window.state.vaultDocs;
    const added = docs.find(d => d.title === 'Cardiac Report');
    expect(added).toBeDefined();
    expect(added.category).toBe('Lab Report');
  });

  test('medical vault search filter functionality', () => {
    require('../../app.js');

    const searchInput = document.getElementById('vault-search');
    
    // Initial length of vault items
    const vaultGrid = document.getElementById('vault-grid');
    expect(vaultGrid.innerHTML).toContain('Amlodipine Cardiologist Prescription');
    expect(vaultGrid.innerHTML).toContain('Full Bio-lipid Blood Report');

    // Set search query and trigger input event
    searchInput.value = 'Amlodipine';
    searchInput.dispatchEvent(new Event('input'));

    expect(vaultGrid.innerHTML).toContain('Amlodipine Cardiologist Prescription');
    expect(vaultGrid.innerHTML).not.toContain('Full Bio-lipid Blood Report');
  });

  test('geofencing config radius change slider', () => {
    require('../../app.js');

    const slider = document.getElementById('geofence-radius-slider');
    slider.value = 250;
    slider.dispatchEvent(new Event('input'));

    expect(window.state.geofence.radius).toBe(250);
    expect(document.getElementById('geofence-radius-val').textContent).toBe('250 meters');
  });

  test('geofencing wandering simulation coordinates', () => {
    require('../../app.js');

    // Move inside range
    document.getElementById('btn-geo-inside').click();
    expect(window.state.geofence.parentX).toBe(200);
    expect(window.state.geofence.parentY).toBe(150);
    expect(document.getElementById('ov-geofence-status').textContent).toContain('Safe inside bounds');

    // Move near boundary
    document.getElementById('btn-geo-near').click();
    expect(document.getElementById('ov-geofence-status').textContent).toContain('Near boundary');

    // Move outside range (Wandering alert)
    document.getElementById('btn-geo-outside').click();
    expect(document.getElementById('ov-geofence-status').textContent).toContain('ALERT: Wandering!');
    expect(window.state.isEmergency).toBe(true);
  });

  test('IoT anomaly vs normal modes config', () => {
    require('../../app.js');

    // Switch to anomaly mode
    document.getElementById('btn-iot-anomaly').click();
    expect(window.state.iotMode).toBe('anomaly');
    expect(document.getElementById('ambient-alert-badge').classList.contains('hidden')).toBe(false);

    // Switch to normal mode
    document.getElementById('btn-iot-normal').click();
    expect(window.state.iotMode).toBe('normal');
    expect(document.getElementById('ambient-alert-badge').classList.contains('hidden')).toBe(true);
  });

  test('Voice simulation mic input command parser', () => {
    require('../../app.js');

    const input = document.getElementById('voice-input');

    // 1. Empty command
    input.value = '';
    window.triggerVoiceCommandSim();

    // 2. Command "took my pills"
    // Set first routine incomplete
    window.state.routines[0].completed = false;
    input.value = 'took my pills';
    window.triggerVoiceCommandSim();
    expect(window.state.routines[0].completed).toBe(true);

    // Test when all are already completed
    window.state.routines.forEach(r => r.completed = true);
    input.value = 'took my pills';
    window.triggerVoiceCommandSim();
    expect(document.getElementById('voice-output-feed').textContent).toContain('All medication schedule items already marked done');

    // 3. Command "emergency"
    input.value = 'emergency panic';
    window.triggerVoiceCommandSim();
    expect(window.state.isEmergency).toBe(true);

    // 4. Command "log glucose 115"
    input.value = 'log glucose 115';
    window.triggerVoiceCommandSim();
    expect(window.state.vitals[window.state.vitals.length - 1].glucose).toBe(115);

    // 5. Command "log glucose" with invalid syntax
    input.value = 'log glucose high';
    window.triggerVoiceCommandSim();
    expect(document.getElementById('voice-output-feed').textContent).toContain('Syntax error');

    // 6. Command "home check" / "sensor"
    input.value = 'home sensor check';
    window.triggerVoiceCommandSim();
    expect(document.getElementById('voice-output-feed').textContent).toContain('Ambient Smart Telemetry');

    // 7. Unrecognized command
    input.value = 'say hello to my friends';
    window.triggerVoiceCommandSim();
    expect(document.getElementById('voice-output-feed').textContent).toContain('not recognized');

    // 8. Keypress 'Enter' triggers simulation
    input.value = 'emergency';
    const enterEvent = new KeyboardEvent('keypress', { key: 'Enter' });
    input.dispatchEvent(enterEvent);
    expect(window.state.isEmergency).toBe(true);

    // Any other key doesn't trigger
    input.value = 'no trigger';
    const otherKey = new KeyboardEvent('keypress', { key: 'A' });
    input.dispatchEvent(otherKey);
    expect(input.value).toBe('no trigger');
  });

  test('Microphone button live transcribes speech into the command input', () => {
    let instance = null;
    class FakeRecognition {
      constructor() { instance = this; this.started = false; }
      start() { this.started = true; if (this.onstart) this.onstart(); }
      stop() { this.started = false; if (this.onend) this.onend(); }
    }
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;

    require('../../app.js');

    const mic = document.getElementById('btn-voice-mic');
    const input = document.getElementById('voice-input');
    const status = document.getElementById('voice-mic-status');

    mic.click();
    expect(instance.started).toBe(true);
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    expect(status.textContent).toContain('Listening');

    // Interim result streams into the input as live text
    instance.onresult({
      resultIndex: 0,
      results: [Object.assign([{ transcript: 'took my' }], { isFinal: false })]
    });
    expect(input.value).toBe('took my');

    // Final result is retained and executed once the microphone stops
    instance.onresult({
      resultIndex: 0,
      results: [Object.assign([{ transcript: 'took my pills' }], { isFinal: true })]
    });
    expect(input.value).toBe('took my pills');

    window.state.routines[0].completed = false;
    mic.click();
    expect(mic.getAttribute('aria-pressed')).toBe('false');
    expect(window.state.routines[0].completed).toBe(true);
    expect(input.value).toBe('');
  });

  test('Microphone reports recognition errors and falls back without the API', () => {
    let instance = null;
    class FakeRecognition {
      constructor() { instance = this; }
      start() { if (this.onstart) this.onstart(); }
      stop() { if (this.onend) this.onend(); }
    }
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;

    require('../../app.js');

    const mic = document.getElementById('btn-voice-mic');
    const status = document.getElementById('voice-mic-status');

    mic.click();
    instance.onerror({ error: 'not-allowed' });
    expect(status.textContent).toContain('Microphone permission denied');
    expect(mic.getAttribute('aria-pressed')).toBe('false');

    // Without the Web Speech API the typed command is executed instead
    delete window.SpeechRecognition;
    delete window.webkitSpeechRecognition;
    document.getElementById('voice-input').value = 'emergency panic';
    mic.click();
    expect(status.textContent).toContain('not supported');
    expect(window.state.isEmergency).toBe(true);
  });

  test('Emergency numbers render as dialable tel links', () => {
    require('../../app.js');

    window.state.emergency = { countryCode: 'NP', label: 'Nepal', source: 'manual', detectedAt: null };
    window.renderEmergencyNumbers();

    const cards = document.querySelectorAll('#emergency-numbers-grid a');
    expect(cards.length).toBe(4);
    expect(cards[0].getAttribute('href')).toBe('tel:100');
    expect(cards[0].getAttribute('aria-label')).toBe('Call Police on 100');
    expect(cards[0].textContent).toContain('Tap to call');
    expect(document.getElementById('sos-local-number').getAttribute('href')).toBe('tel:112');
  });

  test('escapeHtml neutralises markup characters', () => {
    require('../../app.js');

    expect(window.escapeHtml(`<img src=x onerror="a('b')">&`))
      .toBe('&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;');
    expect(window.escapeHtml(null)).toBe('');
    expect(window.escapeHtml(undefined)).toBe('');
    expect(window.escapeHtml(42)).toBe('42');
  });

  test('records imported from a backup are rendered as text, never as markup', () => {
    require('../../app.js');

    const payload = '<img src=x onerror="window.__pwned=true">';
    const restored = window.applyBackup({
      app: 'basa',
      version: 1,
      data: {
        routines: [{ id: '1);window.__pwned=true;(', name: payload, time: '08:00', category: 'medication', dosage: payload, completed: true, completedTime: payload }],
        vitals: [{ date: payload, systolic: payload, diastolic: 80, pulse: 70, glucose: 90, temp: 36.6 }],
        careEvents: [{ id: 1, name: payload, assignee: payload, date: payload, category: payload }],
        careNotes: [{ id: 1, author: payload, timestamp: '2026-08-26T10:15:00.000Z', text: payload }],
        vaultDocs: [{ id: 1, title: payload, category: payload, size: payload, date: payload }],
        geofence: { logs: [{ time: payload, event: payload }] }
      }
    });
    expect(restored).toBe(true);

    const containers = [
      'overview-routine-list', 'scheduler-items-container', 'scheduler-history-log',
      'vitals-history-tbody', 'careteam-calendar-container', 'careteam-notes-list',
      'vault-grid', 'geofence-alert-log', 'overview-log-timeline'
    ];
    containers.forEach(id => {
      const el = document.getElementById(id);
      expect(el.querySelector('img')).toBeNull();
      expect(el.textContent).toContain(payload);
    });

    // A hostile id must stay a string argument instead of breaking out of the onclick handler
    const undoBtn = document.querySelector('#scheduler-items-container button');
    expect(undoBtn.getAttribute('onclick')).toBe('toggleRoutineComplete("1);window.__pwned=true;(")');
    expect(window.__pwned).toBeUndefined();
  });

  test('numeric routine ids still toggle through the inline handler', () => {
    require('../../app.js');

    const routine = window.state.routines[0];
    expect(routine).toBeDefined();
    const before = routine.completed;
    const btn = document.querySelector('#scheduler-items-container button');
    expect(btn.getAttribute('onclick')).toBe(`toggleRoutineComplete(${routine.id})`);
    window.toggleRoutineComplete(routine.id);
    expect(window.state.routines[0].completed).toBe(!before);
  });

  test('Wellness memory game focus puzzles matching and victory logic', () => {    jest.useFakeTimers();
    require('../../app.js');

    // Click cards to test flipping
    const cards = window.state.game.cards;
    expect(cards.length).toBe(12);

    // Flip first card
    const firstCardId = cards[0].id;
    window.handleMemoryFlip(firstCardId);
    expect(cards[0].flipped).toBe(true);

    // Try flipping the same card again (should do nothing)
    window.handleMemoryFlip(firstCardId);
    expect(window.state.game.flipped.length).toBe(1);

    // Find a non-matching card to flip
    const secondCard = cards.find(c => c.emoji !== cards[0].emoji);
    window.handleMemoryFlip(secondCard.id);
    expect(window.state.game.flipped.length).toBe(2);

    // Fast-forward timeout to flip back non-matching
    jest.advanceTimersByTime(1000);
    expect(cards[0].flipped).toBe(false);
    expect(secondCard.flipped).toBe(false);
    expect(window.state.game.flipped.length).toBe(0);

    // Now test a matching flip
    const matchCard = cards.find(c => c.emoji === cards[0].emoji && c.id !== cards[0].id);
    window.handleMemoryFlip(firstCardId);
    window.handleMemoryFlip(matchCard.id);
    expect(cards[0].matched).toBe(true);
    expect(matchCard.matched).toBe(true);
    expect(window.state.game.matches).toBe(1);

    // Reset game
    document.getElementById('btn-reset-game').click();
    expect(window.state.game.matches).toBe(0);

    // Auto-solve the game to trigger victory condition
    // For each pair, flip them
    const freshCards = window.state.game.cards;
    const emojiMap = {};
    freshCards.forEach(c => {
      if (!emojiMap[c.emoji]) {
        emojiMap[c.emoji] = [];
      }
      emojiMap[c.emoji].push(c);
    });

    Object.values(emojiMap).forEach(([cardA, cardB]) => {
      window.handleMemoryFlip(cardA.id);
      window.handleMemoryFlip(cardB.id);
    });

    expect(window.state.game.matches).toBe(6);
    // Fast-forward the celebration toast timeout
    jest.advanceTimersByTime(500);
    expect(document.getElementById('toast-container').textContent).toContain('memory challenge');
  });

  test('vitals trend SVG rendering for different types and empty state', () => {
    require('../../app.js');

    // Clear vitals to test empty state
    window.state.vitals = [];
    window.renderVitalsChart('bp');
    expect(document.getElementById('vitals-svg-canvas').innerHTML).toContain('No vitals entries logged yet.');

    // Add multiple entries to draw chart lines properly
    window.state.vitals = [
      { date: "2026-08-22", systolic: 120, diastolic: 80, pulse: 70, glucose: 90, temp: 36.5 },
      { date: "2026-08-23", systolic: 125, diastolic: 82, pulse: 72, glucose: 95, temp: 36.6 },
    ];

    // BP chart
    window.renderVitalsChart('bp');
    expect(document.getElementById('vitals-svg-canvas').innerHTML).toContain('mmHg (Systolic)');

    // Pulse chart
    window.renderVitalsChart('pulse');
    expect(document.getElementById('vitals-svg-canvas').innerHTML).toContain('Heart Rate (bpm)');

    // Glucose chart
    window.renderVitalsChart('glucose');
    expect(document.getElementById('vitals-svg-canvas').innerHTML).toContain('Glucose (mg/dL)');

    // Temp chart
    window.renderVitalsChart('temp');
    expect(document.getElementById('vitals-svg-canvas').innerHTML).toContain('Temperature (°C)');

    // Verify SVG circles interactive tooltips
    const circles = document.querySelectorAll('#vitals-svg-canvas circle');
    expect(circles.length).toBe(2);

    const firstCircle = circles[0];
    const tooltip = document.getElementById('chart-tooltip');

    // mouseover
    firstCircle.dispatchEvent(new Event('mouseover'));
    expect(firstCircle.getAttribute('r')).toBe('8');
    expect(tooltip.classList.contains('hidden')).toBe(false);

    // mouseout
    firstCircle.dispatchEvent(new Event('mouseout'));
    expect(firstCircle.getAttribute('r')).toBe('5');
    expect(tooltip.classList.contains('hidden')).toBe(true);
  });

  test('chart points visibly identify simulated vitals and label their tooltip', () => {
    require('../../app.js');
    window.state.vitals = [
      { date: '2026-09-15', systolic: 120, diastolic: 80, pulse: 70, glucose: 95, temp: 36.6 },
      { date: '2026-09-16', systolic: 130, diastolic: 82, pulse: 75, glucose: 100, temp: 36.7, source: 'Garmin' }
    ];

    window.renderVitalsChart('bp');
    const circles = [...document.querySelectorAll('#vitals-svg-canvas circle')];
    expect(circles.map(circle => circle.getAttribute('data-simulated'))).toEqual(['false', 'true']);
    expect(circles[1].getAttribute('stroke')).toBe('#d97706');
    circles[1].dispatchEvent(new MouseEvent('mouseover', { clientX: 100, clientY: 100 }));
    expect(document.getElementById('chart-tooltip').textContent).toContain('[Simulated] 2026-09-16');
  });

  test('coverage extension tests for empty states and edge cases', () => {
    require('../../app.js');

    // 1. Shift vitals when more than 10 records are added
    window.state.vitals = [];
    for (let i = 0; i < 10; i++) {
      window.state.vitals.push({
        date: `2026-08-${10 + i}`,
        systolic: 120,
        diastolic: 80,
        pulse: 72,
        glucose: 100,
        temp: 36.6
      });
    }
    // Now trigger form submit to add 11th vital
    document.getElementById('vital-systolic').value = '130';
    document.getElementById('vital-diastolic').value = '85';
    document.getElementById('vital-pulse').value = '75';
    document.getElementById('vital-glucose').value = '105';
    document.getElementById('vital-temp').value = '36.8';
    document.getElementById('vitals-form').dispatchEvent(new Event('submit'));
    // The length should still be 10, meaning state.vitals.shift() was executed (line 360 covered)
    expect(window.state.vitals.length).toBe(10);

    // 2. Clear vitals and verify "No logs found." is rendered in history table (line 1090 covered)
    window.state.vitals = [];
    window.updateUI();
    expect(document.getElementById('vitals-history-tbody').textContent).toContain('No logs found.');

    // 3. Clear careEvents and check calendarContainer (line 1120 covered)
    window.state.careEvents = [];
    window.updateUI();
    expect(document.getElementById('careteam-calendar-container').textContent).toContain('No scheduled appointments inside care circle.');

    // 4. Clear careNotes and check notesList (line 1149 covered)
    window.state.careNotes = [];
    window.updateUI();
    expect(document.getElementById('careteam-notes-list').textContent).toContain('No wellness discussion logs recorded yet.');

    // 5. Clear vaultDocs and search for a non-existent document to show "No matching prescriptions or files located." (line 1177 covered)
    window.state.vaultDocs = [];
    document.getElementById('vault-search').value = 'unknownfile';
    window.updateUI();
    expect(document.getElementById('vault-grid').textContent).toContain('No matching prescriptions or files located.');

    // 6. Test secure vault decryption preview clicking (line 1203 covered) and Insurance category (line 1185)
    window.state.vaultDocs = [
      { id: 1, title: "Test Doc", category: "Prescription", size: "1 MB", date: "2026-08-26" },
      { id: 2, title: "Insurance Doc", category: "Insurance", size: "2 MB", date: "2026-08-26" }
    ];
    document.getElementById('vault-search').value = '';
    window.updateUI();
    const vaultCards = document.querySelectorAll('#vault-grid > div');
    expect(vaultCards.length).toBe(2);
    vaultCards[0].dispatchEvent(new Event('click'));
    expect(document.getElementById('toast-container').textContent).toContain('Test Doc');

    // 7. Non-existent routine toggle
    window.toggleRoutineComplete(9999);

    // 8. Add caregiver note in parent mode (line 414 covered)
    window.state.viewMode = 'parent';
    document.getElementById('note-text').value = 'Parent notes';
    document.getElementById('careteam-note-form').dispatchEvent(new Event('submit'));
    expect(window.state.careNotes[0].author).toBe('Self (Parent)');

    // 9. Timeline with geofence log color dot (line 1303)
    window.state.geofence.logs = [{ time: '12:00', event: '🚨 Wandered outside safe perimeter zone!' }];
    window.updateUI();
    expect(document.getElementById('overview-log-timeline').innerHTML).toContain('bg-yellow-500 animate-pulse');

    // 10. Clear everything and check if the activity feed timeline is empty (line 1293 covered)
    window.state.vitals = [];
    window.state.emergencyLog = [];
    window.state.routines = [];
    window.state.geofence.logs = [];
    window.state.careNotes = [];
    window.updateUI();
    expect(document.getElementById('overview-log-timeline').textContent).toContain('No activity logged today yet.');
  });

  test('hamburger menu opens, closes and hides the navigation drawer', () => {
    require('../../app.js');

    const hamburger = document.getElementById('btn-hamburger');
    const overlay = document.getElementById('nav-overlay');

    // Drawer starts closed
    expect(document.body.classList.contains('nav-open')).toBe(false);
    expect(overlay.classList.contains('hidden')).toBe(true);
    expect(hamburger.getAttribute('aria-expanded')).toBe('false');

    // Opening via the hamburger button
    hamburger.dispatchEvent(new Event('click'));
    expect(document.body.classList.contains('nav-open')).toBe(true);
    expect(overlay.classList.contains('hidden')).toBe(false);
    expect(hamburger.getAttribute('aria-expanded')).toBe('true');

    // Toggling closes it again
    hamburger.dispatchEvent(new Event('click'));
    expect(document.body.classList.contains('nav-open')).toBe(false);

    // Overlay click closes the drawer
    window.openNav();
    overlay.dispatchEvent(new Event('click'));
    expect(document.body.classList.contains('nav-open')).toBe(false);

    // Dedicated close button
    window.openNav();
    document.getElementById('btn-close-nav').dispatchEvent(new Event('click'));
    expect(document.body.classList.contains('nav-open')).toBe(false);

    // Escape key closes the drawer, other keys do not
    window.openNav();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'A' }));
    expect(document.body.classList.contains('nav-open')).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.body.classList.contains('nav-open')).toBe(false);

    // Selecting a navigation entry closes the drawer and switches panels
    window.openNav();
    document.querySelector("button[data-tab='vault']").dispatchEvent(new Event('click'));
    expect(window.state.activeTab).toBe('vault');
    expect(document.body.classList.contains('nav-open')).toBe(false);
  });

  test('navigation drawer keeps keyboard focus inside and restores it on close', () => {
    require('../../app.js');

    const hamburger = document.getElementById('btn-hamburger');
    const sidebar = document.getElementById('sidebar');

    window.openNav();
    expect(sidebar.getAttribute('aria-modal')).toBe('true');
    // Focus moves into the drawer when it opens
    expect(sidebar.contains(document.activeElement)).toBe(true);

    const focusable = Array.from(sidebar.querySelectorAll(
      'button, a[href], select, input, textarea, [tabindex]:not([tabindex="-1"])'
    ));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    // Tab from the last control wraps back to the first
    last.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(document.activeElement).toBe(first);

    // Shift+Tab from the first control wraps to the last
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    expect(document.activeElement).toBe(last);

    // Other keys are ignored by the trap
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(document.activeElement).toBe(last);

    // Closing returns focus to the hamburger trigger
    window.closeNav();
    expect(sidebar.getAttribute('aria-modal')).toBe('false');
    expect(document.activeElement).toBe(hamburger);

    // The trap does nothing while the drawer is closed
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(document.activeElement).toBe(hamburger);
  });

  test('toasts announce actions, auto-dismiss and can be closed manually', () => {
    jest.useFakeTimers();
    require('../../app.js');

    const container = document.getElementById('toast-container');

    // Adding a routine confirms with a success toast
    document.getElementById('routine-name').value = 'Evening walk';
    document.getElementById('routine-time').value = '18:00';
    document.getElementById('routine-form').dispatchEvent(new Event('submit'));
    jest.advanceTimersByTime(20);

    const toast = container.querySelector('.toast');
    expect(toast).not.toBeNull();
    expect(toast.classList.contains('toast-success')).toBe(true);
    expect(toast.textContent).toContain('Evening walk');
    expect(toast.classList.contains('toast-visible')).toBe(true);

    // It disappears on its own
    jest.advanceTimersByTime(5000);
    expect(container.querySelectorAll('.toast').length).toBe(0);

    // Unknown tones fall back to the neutral info style and can be dismissed
    window.showToast('Manual message', 'nonsense');
    jest.advanceTimersByTime(20);
    const infoToast = container.querySelector('.toast');
    expect(infoToast.classList.contains('toast-info')).toBe(true);
    infoToast.querySelector('.toast-close').dispatchEvent(new Event('click'));
    jest.advanceTimersByTime(300);
    expect(container.querySelectorAll('.toast').length).toBe(0);

    // Empty messages are ignored
    expect(window.showToast('')).toBeNull();

    jest.useRealTimers();
  });

  test('parent setup page saves, persists and re-renders the profile', () => {
    require('../../app.js');

    expect(document.getElementById('setup-parent-summary').textContent).toContain('No parent profile saved yet');

    document.getElementById('parent-name').value = 'Ram Shrestha';
    document.getElementById('parent-dob').value = '1948-04-12';
    document.getElementById('parent-phone').value = '+977 9800000000';
    document.getElementById('parent-blood').value = 'O+';
    document.getElementById('parent-address').value = 'Basa House, Kathmandu';
    document.getElementById('parent-conditions').value = 'Hypertension';
    document.getElementById('parent-allergies').value = 'Penicillin';
    document.getElementById('parent-doctor').value = 'Dr. Roberts';
    document.getElementById('parent-doctor-phone').value = '+977 14000000';
    document.getElementById('parent-large-text').checked = true;
    document.getElementById('setup-parent-form').dispatchEvent(new Event('submit'));

    expect(window.state.parentProfile.name).toBe('Ram Shrestha');
    expect(window.state.parentProfile.largeText).toBe(true);
    // Large text preference switches the dashboard into the parent view
    expect(window.state.viewMode).toBe('parent');
    expect(document.body.classList.contains('parent-mode')).toBe(true);

    const summary = document.getElementById('setup-parent-summary').textContent;
    expect(summary).toContain('Ram Shrestha');
    expect(summary).toContain('Dr. Roberts');

    // Persisted into the storage layer
    expect(JSON.parse(window.localStorage.getItem('basa_parentProfile')).address).toBe('Basa House, Kathmandu');
  });

  test('parent setup summary handles partially filled profiles', () => {
    window.localStorage.setItem('basa_parentProfile', JSON.stringify({ name: 'Solo Parent' }));
    require('../../app.js');

    const summary = document.getElementById('setup-parent-summary').textContent;
    expect(summary).toContain('Solo Parent');
    expect(summary).toContain('None recorded');
    expect(summary).toContain('Disabled');
    expect(document.getElementById('parent-large-text').checked).toBe(false);
  });

  test('child setup page saves caregiver details and alert preferences', () => {
    require('../../app.js');

    expect(document.getElementById('setup-child-summary').textContent).toContain('No caregiver profile saved yet');

    document.getElementById('child-name').value = 'Charles';
    document.getElementById('child-relationship').value = 'Daughter';
    document.getElementById('child-email').value = 'charles@example.com';
    document.getElementById('child-phone').value = '+1 555 0100';
    document.getElementById('child-backup-name').value = 'Emma';
    document.getElementById('child-backup-phone').value = '+1 555 0111';
    document.getElementById('child-alert-geofence').checked = false;
    document.getElementById('setup-child-form').dispatchEvent(new Event('submit'));

    expect(window.state.childProfile.name).toBe('Charles');
    expect(window.state.childProfile.relationship).toBe('Daughter');
    expect(window.state.childProfile.alerts).toEqual({ sos: true, geofence: false, medication: true });

    const summary = document.getElementById('setup-child-summary').textContent;
    expect(summary).toContain('Charles');
    expect(summary).toContain('Emma');
    expect(summary).toContain('Off');

    // Reloading the app restores the saved values into the form
    jest.resetModules();
    require('../../app.js');
    expect(document.getElementById('child-name').value).toBe('Charles');
    expect(document.getElementById('child-alert-geofence').checked).toBe(false);
  });

  test('child setup summary falls back gracefully with missing contacts', () => {
    window.localStorage.setItem('basa_childProfile', JSON.stringify({ name: 'Sam', alerts: { sos: false } }));
    require('../../app.js');

    const summary = document.getElementById('setup-child-summary').textContent;
    expect(summary).toContain('Sam');
    expect(summary).toContain('Not set');
    expect(document.getElementById('child-alert-sos').checked).toBe(false);
  });

  test('more than one parent profile can be added, switched and removed', () => {
    require('../../app.js');

    expect(document.getElementById('setup-parent-list').textContent).toContain('No parents added yet');

    document.getElementById('parent-name').value = 'Ram Shrestha';
    document.getElementById('parent-phone').value = '+977 9800000000';
    document.getElementById('setup-parent-form').dispatchEvent(new Event('submit'));

    // Adding a second parent starts from a blank form
    document.getElementById('btn-add-parent').dispatchEvent(new Event('click'));
    expect(document.getElementById('parent-name').value).toBe('');

    document.getElementById('parent-name').value = 'Sita Shrestha';
    document.getElementById('setup-parent-form').dispatchEvent(new Event('submit'));

    expect(window.state.parentProfiles.map(p => p.name)).toEqual(['Ram Shrestha', 'Sita Shrestha']);
    expect(window.state.parentProfile.name).toBe('Sita Shrestha');
    const list = document.getElementById('setup-parent-list').textContent;
    expect(list).toContain('Ram Shrestha');
    expect(list).toContain('Sita Shrestha');

    // Both profiles survive a reload
    jest.resetModules();
    require('../../app.js');
    expect(window.state.parentProfiles).toHaveLength(2);
    expect(document.getElementById('parent-name').value).toBe('Sita Shrestha');

    // Switching back re-populates the form with the first parent
    window.selectParentProfile(0);
    expect(document.getElementById('parent-name').value).toBe('Ram Shrestha');
    expect(window.state.parentProfile.name).toBe('Ram Shrestha');

    window.removeParentProfile(0);
    expect(window.state.parentProfiles.map(p => p.name)).toEqual(['Sita Shrestha']);
    expect(window.state.parentProfile.name).toBe('Sita Shrestha');
  });

  test('more than one caregiver profile can be added, switched and removed', () => {
    require('../../app.js');

    expect(document.getElementById('setup-child-list').textContent).toContain('No caregivers added yet');

    document.getElementById('child-name').value = 'Charles';
    document.getElementById('setup-child-form').dispatchEvent(new Event('submit'));

    document.getElementById('btn-add-child').dispatchEvent(new Event('click'));
    expect(document.getElementById('child-name').value).toBe('');
    expect(document.getElementById('child-alert-sos').checked).toBe(true);

    document.getElementById('child-name').value = 'Emma';
    document.getElementById('child-relationship').value = 'Professional Caregiver';
    document.getElementById('setup-child-form').dispatchEvent(new Event('submit'));

    expect(window.state.childProfiles.map(c => c.name)).toEqual(['Charles', 'Emma']);
    expect(window.state.childProfile.relationship).toBe('Professional Caregiver');

    jest.resetModules();
    require('../../app.js');
    expect(window.state.childProfiles).toHaveLength(2);

    window.selectChildProfile(0);
    expect(document.getElementById('child-name').value).toBe('Charles');

    window.removeChildProfile(1);
    expect(window.state.childProfiles.map(c => c.name)).toEqual(['Charles']);
    expect(window.state.childProfile.name).toBe('Charles');
  });

  test('legacy single profiles are migrated into the profile lists', () => {
    window.localStorage.setItem('basa_parentProfile', JSON.stringify({ name: 'Solo Parent' }));
    window.localStorage.setItem('basa_childProfile', JSON.stringify({ name: 'Solo Child' }));
    require('../../app.js');

    expect(window.state.parentProfiles.map(p => p.name)).toEqual(['Solo Parent']);
    expect(window.state.childProfiles.map(c => c.name)).toEqual(['Solo Child']);
    expect(window.state.parentProfile.name).toBe('Solo Parent');
  });

  test('interface can be switched to Hindi and Bengali and back to English', () => {
    const i18n = require('../../i18n.js');
    window.BASA_LANGUAGES = i18n.BASA_LANGUAGES;
    window.BASA_TRANSLATIONS = i18n.BASA_TRANSLATIONS;
    require('../../app.js');

    const overviewTab = document.querySelector("button[data-tab='overview'] span");
    expect(overviewTab.textContent).toBe('Dashboard Overview');
    expect(document.getElementById('language-select').value).toBe('en');

    window.setLanguage('hi');
    expect(overviewTab.textContent).toBe('डैशबोर्ड अवलोकन');
    expect(document.documentElement.getAttribute('lang')).toBe('hi');
    expect(window.localStorage.getItem('basa_language')).toBe('hi');

    window.setLanguage('bn');
    expect(overviewTab.textContent).toBe('ড্যাশবোর্ড সারসংক্ষেপ');

    window.setLanguage('en');
    expect(overviewTab.textContent).toBe('Dashboard Overview');

    // Unknown languages fall back to English
    window.setLanguage('fr');
    expect(window.state.language).toBe('en');
  });

  test('the saved language is restored on reload and applied to new content', () => {
    const i18n = require('../../i18n.js');
    window.BASA_LANGUAGES = i18n.BASA_LANGUAGES;
    window.BASA_TRANSLATIONS = i18n.BASA_TRANSLATIONS;
    window.localStorage.setItem('basa_language', 'hi');
    require('../../app.js');

    expect(window.state.language).toBe('hi');
    expect(document.getElementById('language-select').value).toBe('hi');
    expect(document.querySelector("button[data-tab='vault'] span").textContent).toBe('चिकित्सा तिजोरी');

    // Re-rendered markup is translated too
    window.updateUI();
    expect(document.querySelector("button[data-tab='vault'] span").textContent).toBe('चिकित्सा तिजोरी');
  });

  test('dark and light mode can be toggled and are persisted', () => {
    require('../../app.js');

    expect(document.body.classList.contains('dark-mode')).toBe(false);

    document.getElementById('btn-theme-toggle').dispatchEvent(new Event('click'));
    expect(window.state.theme).toBe('dark');
    expect(document.body.classList.contains('dark-mode')).toBe(true);
    expect(document.getElementById('btn-theme-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(window.localStorage.getItem('basa_theme')).toBe('dark');

    document.getElementById('btn-theme-toggle').dispatchEvent(new Event('click'));
    expect(window.state.theme).toBe('light');
    expect(document.body.classList.contains('dark-mode')).toBe(false);

    // The stored theme is applied on the next load
    window.localStorage.setItem('basa_theme', 'dark');
    jest.resetModules();
    require('../../app.js');
    expect(document.body.classList.contains('dark-mode')).toBe(true);
  });

  test('emergency numbers fall back to the international line without IP lookup', () => {
    require('../../app.js');

    // JSDOM has no fetch, so the fallback entry is used
    expect(window.state.emergency.countryCode).toBe('DEFAULT');
    expect(window.getEmergencyNumbers().general).toBe('112');
    expect(document.getElementById('emergency-numbers-grid').textContent).toContain('112');
    expect(document.getElementById('emergency-numbers-note').textContent).toContain('IP location unavailable');
    expect(document.getElementById('sos-local-number').textContent).toBe('112');

    // Country dropdown is populated from the offline directory
    const select = document.getElementById('emergency-country-select');
    expect(select.options.length).toBe(Object.keys(window.EMERGENCY_NUMBERS).length);
  });

  test('emergency numbers resolve from the IP location lookup', async () => {
    window.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ country_code: 'np', city: 'Kathmandu', country_name: 'Nepal' })
    });

    require('../../app.js');
    await window.detectEmergencyLocation(true);

    expect(window.fetch).toHaveBeenCalledWith('https://ipapi.co/json/', expect.any(Object));
    expect(window.state.emergency.countryCode).toBe('NP');
    expect(window.state.emergency.source).toBe('ip');
    expect(document.getElementById('emergency-location').textContent).toBe('Kathmandu, Nepal');
    expect(document.getElementById('emergency-numbers-grid').textContent).toContain('102');
    expect(document.getElementById('emergency-numbers-note').textContent).toContain('Detected from your IP address');
    expect(document.getElementById('sos-local-number').textContent).toBe('112');

    delete window.fetch;
  });

  test('emergency numbers handle failed and rejected IP lookups', async () => {
    window.fetch = jest.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    require('../../app.js');

    await window.detectEmergencyLocation(true);
    expect(window.state.emergency.countryCode).toBe('DEFAULT');
    expect(window.state.emergency.source).toBe('fallback');

    window.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    await window.detectEmergencyLocation(true);
    expect(window.state.emergency.countryCode).toBe('DEFAULT');

    // Unknown country codes also fall back to the international entry
    window.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ country_code: 'ZZ' }) });
    await window.detectEmergencyLocation(true);
    expect(window.state.emergency.countryCode).toBe('DEFAULT');

    delete window.fetch;
  });

  test('manual country override wins over IP detection', async () => {
    window.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ country_code: 'US', city: 'Austin', country_name: 'United States' })
    });
    require('../../app.js');

    const select = document.getElementById('emergency-country-select');
    select.value = 'JP';
    select.dispatchEvent(new Event('change'));

    expect(window.state.emergency.countryCode).toBe('JP');
    expect(window.state.emergency.source).toBe('manual');
    expect(document.getElementById('emergency-location').textContent).toBe('Japan');
    expect(document.getElementById('emergency-numbers-note').textContent).toContain('selected manually');

    // A non-forced detection keeps the manual choice
    await window.detectEmergencyLocation(false);
    expect(window.state.emergency.countryCode).toBe('JP');

    // A forced detection overrides it again
    await window.detectEmergencyLocation(true);
    expect(window.state.emergency.countryCode).toBe('US');

    delete window.fetch;
  });

  test('state hydrates asynchronously from the NoSQL database when available', async () => {
    const stored = {
      routines: [{ id: 7, name: 'DB Routine', time: '09:00', category: 'medication', dosage: '1 pill', completed: false }],
      viewMode: 'parent',
      geofence_radius: 175
    };

    window.BasaDB = {
      isAvailable: () => true,
      engine: () => 'PouchDB (IndexedDB)',
      get: (key, fallback) => {
        const raw = window.localStorage.getItem(`basa_${key}`);
        if (raw === null) return fallback;
        try {
          const parsed = JSON.parse(raw);
          return parsed === null ? fallback : parsed;
        } catch (err) {
          return fallback;
        }
      },
      getString: (key, fallback) => {
        const raw = window.localStorage.getItem(`basa_${key}`);
        if (raw === null) return fallback;
        try {
          const parsed = JSON.parse(raw);
          return typeof parsed === 'string' ? parsed : raw;
        } catch (err) {
          return raw;
        }
      },
      set: jest.fn((key, value) => window.localStorage.setItem(`basa_${key}`, JSON.stringify(value))),
      setString: jest.fn((key, value) => window.localStorage.setItem(`basa_${key}`, String(value))),
      hydrate: jest.fn(() => {
        Object.keys(stored).forEach((key) => {
          window.localStorage.setItem(`basa_${key}`, JSON.stringify(stored[key]));
        });
        return Promise.resolve(stored);
      })
    };

    require('../../app.js');
    await window.hydrateFromDatabase();

    expect(window.BasaDB.hydrate).toHaveBeenCalled();
    expect(window.state.routines[0].name).toBe('DB Routine');
    expect(window.state.viewMode).toBe('parent');
    expect(window.state.geofence.radius).toBe(175);
    expect(document.getElementById('geofence-radius-val').textContent).toBe('175 meters');
    expect(document.getElementById('side-storage-engine').textContent).toContain('PouchDB');
    expect(window.BasaDB.set).toHaveBeenCalled();

    delete window.BasaDB;
  });

  test('an empty NoSQL database is seeded with the current state', async () => {
    window.BasaDB = {
      isAvailable: () => true,
      engine: () => 'PouchDB (IndexedDB)',
      get: (key, fallback) => fallback,
      getString: (key, fallback) => fallback,
      set: jest.fn(),
      setString: jest.fn(),
      hydrate: jest.fn(() => Promise.resolve({}))
    };

    require('../../app.js');
    const hydrated = await window.hydrateFromDatabase();

    expect(hydrated).toBe(false);
    expect(window.BasaDB.set).toHaveBeenCalledWith('routines', expect.any(Array));

    delete window.BasaDB;
  });

  test('hydration is skipped when the NoSQL engine is unavailable', async () => {
    require('../../app.js');
    await expect(window.hydrateFromDatabase()).resolves.toBe(false);
  });

  // BasaDB stand-in for a page served by the Basa API server without PouchDB
  function remoteOnlyBasaDB(overrides = {}) {
    let token = '';
    let stored = false;
    let status = 'idle';
    const mirror = (key, fallback) => {
      const raw = window.localStorage.getItem(`basa_${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    };
    return Object.assign({
      isAvailable: () => false,
      isRemoteEnabled: () => true,
      engine: () => 'Local mirror + Basa API',
      get: mirror,
      getString: mirror,
      set: jest.fn((key, value) => window.localStorage.setItem(`basa_${key}`, JSON.stringify(value))),
      setString: jest.fn((key, value) => window.localStorage.setItem(`basa_${key}`, JSON.stringify(String(value)))),
      hydrate: jest.fn(() => { status = 'ok'; return Promise.resolve({}); }),
      sync: jest.fn(() => { status = 'ok'; return Promise.resolve({}); }),
      getApiToken: () => token,
      setApiToken: jest.fn(async (value) => { token = value; stored = true; return true; }),
      unlockApiToken: jest.fn(async () => { token = 'unlocked-token'; return true; }),
      clearApiToken: jest.fn(() => { token = ''; stored = false; return true; }),
      hasStoredApiToken: () => stored,
      syncStatus: () => ({ status, lastSyncedAt: null }),
      setStatus: (value) => { status = value; }
    }, overrides);
  }

  test('server sync runs at startup even without PouchDB', async () => {
    window.BasaDB = remoteOnlyBasaDB();

    require('../../app.js');
    await expect(window.hydrateFromDatabase()).resolves.toBe(false);

    expect(window.BasaDB.hydrate).toHaveBeenCalled();
    expect(window.BasaDB.set).toHaveBeenCalledWith('routines', expect.any(Array));
    expect(document.getElementById('server-sync').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('server-sync-status').textContent).toBe('Synced with the Basa server.');

    delete window.BasaDB;
  });

  test('later syncs re-render only when the server changed something', async () => {
    window.BasaDB = remoteOnlyBasaDB();
    require('../../app.js');

    await expect(window.syncWithServer()).resolves.toBe(false);

    window.localStorage.setItem('basa_viewMode', JSON.stringify('parent'));
    window.BasaDB.sync.mockImplementation(() => Promise.resolve({ viewMode: 'parent' }));
    await expect(window.syncWithServer()).resolves.toBe(true);
    expect(window.state.viewMode).toBe('parent');

    delete window.BasaDB;
  });

  test('hydration and background sync apply theme and language preferences', async () => {
    const i18n = require('../../i18n.js');
    window.BASA_LANGUAGES = i18n.BASA_LANGUAGES;
    window.BASA_TRANSLATIONS = i18n.BASA_TRANSLATIONS;
    window.BasaDB = remoteOnlyBasaDB();
    require('../../app.js');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const preferences = { theme: 'dark', language: 'hi' };
    window.BasaDB.hydrate.mockImplementation(() => {
      Object.entries(preferences).forEach(([key, value]) => {
        window.localStorage.setItem(`basa_${key}`, JSON.stringify(value));
      });
      return Promise.resolve(preferences);
    });
    await expect(window.hydrateFromDatabase()).resolves.toBe(true);

    const overviewTab = document.querySelector("button[data-tab='overview'] span");
    const toggle = document.getElementById('btn-theme-toggle');
    expect(document.body.classList.contains('dark-mode')).toBe(true);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(document.getElementById('language-select').value).toBe('hi');
    expect(document.documentElement.lang).toBe('hi');
    expect(overviewTab.textContent).toBe('डैशबोर्ड अवलोकन');

    window.localStorage.setItem('basa_theme', JSON.stringify('light'));
    window.localStorage.setItem('basa_language', JSON.stringify('en'));
    window.BasaDB.sync.mockResolvedValue({ theme: 'light', language: 'en' });
    await expect(window.syncWithServer()).resolves.toBe(true);

    expect(document.body.classList.contains('dark-mode')).toBe(false);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(document.getElementById('language-select').value).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(overviewTab.textContent).toBe('Dashboard Overview');

    delete window.BasaDB;
  });

  test('background syncs keep an open setup form and a profile being added', async () => {
    window.BasaDB = remoteOnlyBasaDB();
    require('../../app.js');
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the startup sync finish

    window.switchTab('setup-parent');
    window.startNewParentProfile();
    const addingIndex = window.state.activeParentIndex;
    expect(addingIndex).toBe(window.state.parentProfiles.length);
    document.getElementById('parent-name').value = 'Half typed';

    const notes = [{ id: 99, author: 'Emma', text: 'From the other device', time: '2026-01-01T00:00:00.000Z' }];
    window.localStorage.setItem('basa_careNotes', JSON.stringify(notes));
    window.BasaDB.sync.mockImplementation(() => Promise.resolve({ careNotes: notes }));
    await expect(window.syncWithServer()).resolves.toBe(true);

    expect(window.state.careNotes[0].text).toBe('From the other device');
    expect(window.state.activeParentIndex).toBe(addingIndex);
    expect(document.getElementById('parent-name').value).toBe('Half typed');

    // Unrelated changes do not redraw the setup form on navigation either
    window.switchTab('overview');
    window.switchTab('setup-parent');
    expect(document.getElementById('parent-name').value).toBe('Half typed');

    document.getElementById('parent-phone').value = 'Unsaved phone';
    window.switchTab('overview');
    await expect(window.syncWithServer()).resolves.toBe(true);
    window.switchTab('setup-parent');
    expect(document.getElementById('parent-name').value).toBe('Half typed');
    expect(document.getElementById('parent-phone').value).toBe('Unsaved phone');

    delete window.BasaDB;
  });

  test.each(['parent', 'child'])('preserves a %s draft when synced profiles are reordered', async (kind) => {
    window.BasaDB = remoteOnlyBasaDB();
    window.localStorage.setItem(`basa_${kind}Profiles`, JSON.stringify([{ name: 'Alice' }, { name: 'Bob' }]));
    require('../../app.js');
    await new Promise((resolve) => setTimeout(resolve, 0));

    document.getElementById(`${kind}-name`).value = 'Alice draft';
    window.switchTab('overview');
    const updated = [{ name: 'Bob' }, { name: 'Alice remote' }];
    window.localStorage.setItem(`basa_${kind}Profiles`, JSON.stringify(updated));
    window.BasaDB.sync.mockResolvedValue({ [`${kind}Profiles`]: updated });
    await window.syncWithServer();
    await window.syncWithServer();
    window.switchTab(`setup-${kind}`);
    expect(document.getElementById(`${kind}-name`).value).toBe('Alice draft');
    expect(document.getElementById(`setup-${kind}-list`).textContent).toContain('Alice remote');

    const confirm = jest.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    document.getElementById(`setup-${kind}-form`).dispatchEvent(new Event('submit'));
    expect(window.state[`${kind}Profiles`].map(p => p.name)).toEqual(['Bob', 'Alice remote']);
    expect(document.getElementById(`${kind}-name`).value).toBe('Alice draft');
    document.getElementById(`setup-${kind}-form`).dispatchEvent(new Event('submit'));
    expect(window.state[`${kind}Profiles`].map(p => p.name)).toEqual(['Bob', 'Alice remote', 'Alice draft']);
    confirm.mockRestore();
    delete window.BasaDB;
  });

  test('saving one conflicted profile draft keeps the other draft and its conflict', async () => {
    window.BasaDB = remoteOnlyBasaDB();
    window.localStorage.setItem('basa_parentProfiles', JSON.stringify([{ name: 'Parent' }]));
    window.localStorage.setItem('basa_childProfiles', JSON.stringify([{ name: 'Caregiver' }]));
    require('../../app.js');
    await new Promise((resolve) => setTimeout(resolve, 0));
    document.getElementById('parent-name').value = 'Parent draft';
    document.getElementById('child-name').value = 'Caregiver draft';

    const changed = { parentProfiles: [{ name: 'Remote parent' }], childProfiles: [{ name: 'Remote caregiver' }] };
    Object.entries(changed).forEach(([key, value]) => window.localStorage.setItem(`basa_${key}`, JSON.stringify(value)));
    window.BasaDB.sync.mockResolvedValue(changed);
    await window.syncWithServer();

    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    document.getElementById('setup-parent-form').dispatchEvent(new Event('submit'));
    expect(document.getElementById('child-name').value).toBe('Caregiver draft');
    document.getElementById('setup-child-form').dispatchEvent(new Event('submit'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(window.state.childProfiles.map(p => p.name)).toEqual(['Remote caregiver', 'Caregiver draft']);
    confirm.mockRestore();
    delete window.BasaDB;
  });

  test('the server sync section stays hidden on static hosting', () => {
    require('../../app.js');
    expect(document.getElementById('server-sync').classList.contains('hidden')).toBe(true);
  });

  test('the API token is saved from the drawer form and never echoed back', async () => {
    window.BasaDB = remoteOnlyBasaDB();
    require('../../app.js');

    const input = document.getElementById('api-token-input');
    const passphrase = document.getElementById('api-token-passphrase');
    expect(input.type).toBe('password');
    expect(passphrase.type).toBe('password');
    expect(document.getElementById('btn-clear-api-token').disabled).toBe(true);

    await expect(window.saveApiToken('  ')).resolves.toBe(false);
    expect(window.BasaDB.setApiToken).not.toHaveBeenCalled();

    input.value = 'secret-token';
    passphrase.value = 'secret-passphrase';
    document.getElementById('server-sync').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(window.BasaDB.setApiToken).toHaveBeenCalledWith('secret-token', 'secret-passphrase');
    expect(window.BasaDB.sync).toHaveBeenCalled();
    expect(window.BasaDB.sync).toHaveBeenCalledWith({ afterCurrent: true });
    expect(input.value).toBe('');
    expect(passphrase.value).toBe('');
    expect(document.body.innerHTML).not.toContain('secret-token');
    expect(document.body.innerHTML).not.toContain('secret-passphrase');
    expect(document.getElementById('toast-container').textContent).toContain('API token saved. Synced with the Basa server.');

    document.getElementById('btn-clear-api-token').click();
    expect(window.BasaDB.clearApiToken).toHaveBeenCalled();
    expect(input.placeholder).toBe('API token');

    delete window.BasaDB;
  });

  test('a rejected API token is reported', async () => {
    window.BasaDB = remoteOnlyBasaDB();
    window.BasaDB.sync.mockImplementation(() => {
      window.BasaDB.setStatus('unauthorized');
      return Promise.resolve({});
    });
    const i18n = require('../../i18n.js');
    window.BASA_LANGUAGES = i18n.BASA_LANGUAGES;
    window.BASA_TRANSLATIONS = i18n.BASA_TRANSLATIONS;
    require('../../app.js');

    await expect(window.saveApiToken('wrong', 'passphrase')).resolves.toBe(false);
    const status = document.getElementById('server-sync-status');
    expect(status.textContent).toBe('The server rejected the API token.');
    expect(status.classList.contains('text-red-600')).toBe(true);

    window.setLanguage('hi');
    expect(status.textContent).toBe('सर्वर ने एपीआई टोकन अस्वीकार कर दिया।');

    delete window.BasaDB;
  });

  test('a rejected sync request is reported without claiming the server is unreachable', async () => {
    window.BasaDB = remoteOnlyBasaDB();
    window.BasaDB.sync.mockImplementation(() => {
      window.BasaDB.setStatus('rejected');
      return Promise.resolve({});
    });
    const i18n = require('../../i18n.js');
    window.BASA_LANGUAGES = i18n.BASA_LANGUAGES;
    window.BASA_TRANSLATIONS = i18n.BASA_TRANSLATIONS;
    require('../../app.js');

    await expect(window.saveApiToken('token', 'passphrase')).resolves.toBe(false);
    const status = document.getElementById('server-sync-status');
    expect(status.textContent).toBe('The server rejected a sync request - changes are kept on this device.');
    expect(status.classList.contains('text-red-600')).toBe(true);
    window.setLanguage('hi');
    expect(status.textContent).toBe('सर्वर ने सिंक अनुरोध अस्वीकार कर दिया - बदलाव इसी उपकरण पर रखे गए हैं।');

    delete window.BasaDB;
  });

  test('a locked token blocks sync until successfully unlocked', async () => {
    let unlocked = false;
    window.BasaDB = remoteOnlyBasaDB({
      hasStoredApiToken: () => true,
      getApiToken: () => unlocked ? 'secret-token' : '',
      unlockApiToken: jest.fn(async (passphrase) => {
        if (passphrase !== 'correct') return false;
        unlocked = true;
        return true;
      })
    });
    const i18n = require('../../i18n.js');
    window.BASA_LANGUAGES = i18n.BASA_LANGUAGES;
    window.BASA_TRANSLATIONS = i18n.BASA_TRANSLATIONS;
    require('../../app.js');
    const status = document.getElementById('server-sync-status');
    const passphrase = document.getElementById('api-token-passphrase');
    const unlockedEvent = jest.fn();
    window.addEventListener('basa-token-unlocked', unlockedEvent);
    expect(status.textContent).toBe('Token locked. Unlock it to sync.');
    window.setLanguage('bn');
    expect(status.textContent).toBe('টোকেন লক করা আছে। সিঙ্ক করতে আনলক করুন।');
    window.setLanguage('en');
    expect(document.getElementById('btn-clear-api-token').disabled).toBe(false);
    await expect(window.syncWithServer()).resolves.toBe(false);
    expect(window.BasaDB.sync).not.toHaveBeenCalled();

    passphrase.value = 'incorrect';
    document.getElementById('btn-unlock-api-token').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(passphrase.value).toBe('');
    expect(window.BasaDB.sync).not.toHaveBeenCalled();
    expect(document.getElementById('toast-container').textContent).toContain('Could not unlock token.');
    expect(status.textContent).toBe('Token locked. Unlock it to sync.');
    expect(unlockedEvent).not.toHaveBeenCalled();

    await expect(window.unlockApiToken('correct')).resolves.toBe(true);
    expect(window.BasaDB.sync).toHaveBeenCalledTimes(1);
    expect(window.BasaDB.sync).toHaveBeenCalledWith({ afterCurrent: true });
    expect(status.textContent).toBe('Synced with the Basa server.');
    expect(unlockedEvent).toHaveBeenCalledTimes(1);
    window.removeEventListener('basa-token-unlocked', unlockedEvent);
    delete window.BasaDB;
  });

  test('failed token storage and removal are not reported as successful', async () => {
    window.BasaDB = remoteOnlyBasaDB({
      setApiToken: jest.fn(async () => false),
      clearApiToken: jest.fn(() => false),
      hasStoredApiToken: () => true
    });
    require('../../app.js');
    const passphrase = document.getElementById('api-token-passphrase');
    passphrase.value = 'secret';
    await expect(window.saveApiToken('token', passphrase.value)).resolves.toBe(false);
    expect(passphrase.value).toBe('');
    expect(window.BasaDB.sync).not.toHaveBeenCalled();
    expect(document.getElementById('toast-container').textContent).toContain('Could not save token.');
    expect(document.getElementById('toast-container').textContent).not.toContain('API token saved.');
    expect(window.clearApiToken()).toBe(false);
    expect(document.getElementById('toast-container').textContent).toContain('Could not remove token');
    delete window.BasaDB;
  });

  test('wearable providers connect, persist and disconnect', () => {
    require('../../app.js');

    // All three providers are rendered and start disconnected
    expect(document.getElementById('btn-wearable-googlefit').textContent).toContain('Connect');
    expect(document.getElementById('btn-wearable-garmin')).not.toBeNull();
    expect(document.getElementById('btn-wearable-whoop')).not.toBeNull();
    expect(window.state.wearables.providers.googlefit.connected).toBe(false);

    document.getElementById('btn-wearable-googlefit').click();
    expect(window.state.wearables.providers.googlefit.connected).toBe(true);
    expect(document.getElementById('btn-wearable-googlefit').textContent).toContain('Disconnect');
    expect(JSON.parse(window.localStorage.getItem('basa_wearables')).providers.googlefit.connected).toBe(true);

    // Toggling again disconnects and clears the sync stamp
    document.getElementById('btn-wearable-googlefit').click();
    expect(window.state.wearables.providers.googlefit.connected).toBe(false);
    expect(window.state.wearables.providers.googlefit.lastSync).toBeNull();

    // Unknown providers are ignored
    expect(window.toggleWearableConnection('fitbit')).toBeUndefined();
  });

  test('manual sync requires at least one connected wearable', () => {
    require('../../app.js');

    expect(window.syncWearables()).toBe(0);
    expect(document.getElementById('wearables-sync-status').textContent).toContain('Connect Google Fit');
  });

  test('manual sync pulls vitals from every connected wearable', () => {
    require('../../app.js');

    window.toggleWearableConnection('garmin');
    window.toggleWearableConnection('whoop');

    const before = window.state.vitals.length;
    expect(window.syncWearables()).toBe(2);

    const today = new Date().toISOString().split('T')[0];
    const entry = window.state.vitals.find(v => v.date === today);
    expect(entry).toBeDefined();
    expect(entry.source).toContain('Garmin');
    expect(entry.source).toContain('Whoop');
    expect(entry.pulse).toBeGreaterThan(0);
    expect(entry.temp).toBeGreaterThan(30);
    expect(window.state.vitals.length).toBeGreaterThanOrEqual(before);
    expect(window.state.wearables.lastSync).not.toBeNull();
    expect(window.state.wearables.providers.garmin.lastSync).not.toBeNull();
    expect(window.state.careNotes[0].text).toContain('Synced');
    expect(document.getElementById('wearables-sync-status').textContent).toContain('2 source(s) connected');
  });

  test('manual sync button creates a new dated entry when today has no log', () => {
    window.localStorage.setItem('basa_vitals', JSON.stringify([]));
    require('../../app.js');

    window.toggleWearableConnection('googlefit');
    document.getElementById('btn-wearables-sync').click();

    expect(window.state.vitals.length).toBe(1);
    expect(window.state.vitals[0].glucose).toBeGreaterThan(0);
    expect(document.getElementById('wearable-status-googlefit').textContent).toContain('last sync');
  });

  test('wearable sync does not evict real readings to keep the vitals limit', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-16T10:00:00Z'));
    const realVitals = Array.from({ length: 10 }, (_, index) => ({
      date: `2026-09-${String(index + 1).padStart(2, '0')}`,
      systolic: 120 + index,
      diastolic: 80,
      pulse: 70,
      glucose: 95,
      temp: 36.6
    }));
    window.localStorage.setItem('basa_vitals', JSON.stringify(realVitals));
    require('../../app.js');

    window.toggleWearableConnection('googlefit');
    window.syncWearables();

    expect(window.state.vitals).toHaveLength(10);
    expect(window.state.vitals.map(v => v.date)).toEqual(realVitals.map(v => v.date));
    expect(window.state.vitals.every(v => !v.source)).toBe(true);
  });

  test('stored wearable connections are restored on load', () => {
    window.localStorage.setItem('basa_wearables', JSON.stringify({
      providers: { whoop: { connected: true, connectedAt: '2026-08-25T10:00:00.000Z', lastSync: 'not-a-date' } },
      lastSync: '2026-08-25T10:05:00.000Z'
    }));
    require('../../app.js');

    expect(window.state.wearables.providers.whoop.connected).toBe(true);
    expect(window.state.wearables.providers.googlefit.connected).toBe(false);
    // Unparseable timestamps degrade gracefully
    expect(document.getElementById('wearable-status-whoop').textContent).toContain('never');
  });

  // --- Medication & routine reminders -----------------------------------

  test('reminders split pending routines into overdue and due-soon buckets', () => {
    window.localStorage.setItem('basa_routines', JSON.stringify([
      { id: 1, name: 'Morning pill', time: '08:00', category: 'medication', dosage: '5mg', completed: false, completedTime: null },
      { id: 2, name: 'Stretching', time: '10:30', category: 'therapy', dosage: '15 mins', completed: false, completedTime: null },
      { id: 3, name: 'Evening walk', time: '18:00', category: 'routine', dosage: 'Garden', completed: false, completedTime: null },
      { id: 4, name: 'Already done', time: '07:00', category: 'medication', dosage: '1 tab', completed: true, completedTime: '07:05' },
      { id: 5, name: 'Broken time', time: 'later', category: 'routine', dosage: '', completed: false, completedTime: null }
    ]));
    require('../../app.js');

    const reminders = window.getDueReminders(new Date(2026, 8, 16, 10, 0, 0));
    expect(reminders.overdue.map(r => r.id)).toEqual([1]);
    expect(reminders.dueSoon.map(r => r.id)).toEqual([2]);
    expect(reminders.overdue[0].minutesAway).toBe(-120);
    expect(reminders.dueSoon[0].minutesAway).toBe(30);
  });

  test('invalid routine times are ignored by the reminder parser', () => {
    require('../../app.js');

    expect(window.parseRoutineTime('08:15')).toBe(495);
    expect(window.parseRoutineTime('25:00')).toBeNull();
    expect(window.parseRoutineTime('08:75')).toBeNull();
    expect(window.parseRoutineTime('')).toBeNull();
    expect(window.parseRoutineTime(undefined)).toBeNull();
  });

  test('reminder delay labels read naturally', () => {
    require('../../app.js');

    expect(window.formatReminderDelay(0)).toBe('due now');
    expect(window.formatReminderDelay(30)).toBe('in 30 min');
    expect(window.formatReminderDelay(-90)).toBe('1 hr 30 min overdue');
    expect(window.formatReminderDelay(60)).toBe('in 1 hr');
  });

  test('overdue reminders render a card row and the header badge', () => {
    window.localStorage.setItem('basa_routines', JSON.stringify([
      { id: 1, name: 'Morning pill', time: '08:00', category: 'medication', dosage: '5mg', completed: false, completedTime: null }
    ]));
    require('../../app.js');

    window.renderReminders(new Date(2026, 8, 16, 9, 0, 0));

    const badge = document.getElementById('reminder-alert-badge');
    expect(document.getElementById('overview-reminders-list').textContent).toContain('Morning pill');
    expect(document.getElementById('overview-reminders-count').textContent).toContain('1 overdue');
    expect(badge.classList.contains('hidden')).toBe(false);
    expect(document.getElementById('reminder-alert-text').textContent).toBe('1 overdue');

    // Clicking the badge jumps to the scheduler tab
    badge.click();
    expect(window.state.activeTab).toBe('scheduler');
  });

  test('no pending reminders shows the all-clear state', () => {
    window.localStorage.setItem('basa_routines', JSON.stringify([
      { id: 1, name: 'Morning pill', time: '08:00', category: 'medication', dosage: '5mg', completed: true, completedTime: '08:05' }
    ]));
    require('../../app.js');

    window.renderReminders(new Date(2026, 8, 16, 9, 0, 0));

    expect(document.getElementById('overview-reminders-list').textContent).toContain('Nothing due right now');
    expect(document.getElementById('overview-reminders-count').textContent).toBe('All clear');
    expect(document.getElementById('reminder-alert-badge').classList.contains('hidden')).toBe(true);
  });

  // --- Backup & restore --------------------------------------------------

  test('export backup downloads a timestamped JSON file', () => {
    require('../../app.js');

    const createObjectURL = jest.fn().mockReturnValue('blob:basa');
    const revokeObjectURL = jest.fn();
    window.URL.createObjectURL = createObjectURL;
    window.URL.revokeObjectURL = revokeObjectURL;
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const filename = window.exportBackup();

    expect(filename).toMatch(/^basa-backup-\d{4}-\d{2}-\d{2}\.json$/);
    expect(createObjectURL).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:basa');
    expect(clickSpy).toHaveBeenCalled();
    expect(document.getElementById('backup-status').textContent).toContain('Backup saved');

    const backup = window.buildBackup();
    expect(backup.app).toBe('basa');
    expect(backup.data.routines.length).toBe(3);
    expect(backup.data.vitals.length).toBeGreaterThan(0);

    clickSpy.mockRestore();
  });

  test('export backup reports a failure instead of throwing', () => {
    require('../../app.js');

    window.URL.createObjectURL = jest.fn(() => { throw new Error('unsupported'); });

    expect(window.exportBackup()).toBeNull();
    expect(document.getElementById('backup-status').textContent).toContain('Could not export');
  });

  test('applying a backup restores every collection and preference', () => {
    require('../../app.js');

    const restored = window.applyBackup({
      app: 'basa',
      version: 1,
      data: {
        routines: [{ id: 9, name: 'Restored pill', time: '09:00', category: 'medication', dosage: '2mg', completed: false, completedTime: null }],
        vitals: [{ date: '2026-09-01', systolic: 118, diastolic: 76, pulse: 68, glucose: 90, temp: 36.4 }],
        careEvents: [],
        careNotes: [],
        vaultDocs: [{ id: 3, title: 'Restored report', category: 'Lab Report', size: '1 MB', date: '2026-09-01' }],
        geofence: { radius: 250, parentX: 210, parentY: 160, logs: [] },
        emergencyLog: [],
        parentProfiles: [{ name: 'Restored Parent' }],
        childProfiles: [{ name: 'Restored Child' }],
        activeParentIndex: 0,
        activeChildIndex: 0,
        wearables: { providers: { whoop: { connected: true } }, lastSync: null },
        theme: 'dark',
        viewMode: 'parent',
        language: 'en'
      }
    });

    expect(restored).toBe(true);
    expect(window.state.routines[0].name).toBe('Restored pill');
    expect(window.state.vaultDocs[0].title).toBe('Restored report');
    expect(window.state.geofence.radius).toBe(250);
    expect(window.state.parentProfile.name).toBe('Restored Parent');
    expect(window.state.childProfile.name).toBe('Restored Child');
    expect(window.state.wearables.providers.whoop.connected).toBe(true);
    expect(window.state.theme).toBe('dark');
    expect(window.state.viewMode).toBe('parent');
    expect(JSON.parse(window.localStorage.getItem('basa_routines'))[0].name).toBe('Restored pill');
    expect(document.getElementById('backup-status').textContent).toContain('restored');
  });

  test('invalid backups are rejected without touching the state', () => {
    require('../../app.js');

    const before = window.state.routines.length;
    expect(window.applyBackup(null)).toBe(false);
    expect(window.applyBackup({ app: 'basa' })).toBe(false);
    expect(window.state.routines.length).toBe(before);
    expect(document.getElementById('backup-status').textContent).toContain('not a valid basa backup');
  });

  test('importing a backup file parses and restores it', async () => {
    require('../../app.js');

    const payload = JSON.stringify({
      app: 'basa',
      version: 1,
      data: { routines: [{ id: 42, name: 'Imported task', time: '11:00', category: 'routine', dosage: '', completed: false, completedTime: null }] }
    });

    const file = new File([payload], 'basa-backup.json', { type: 'application/json' });
    await expect(window.importBackupFile(file)).resolves.toBe(true);
    expect(window.state.routines[0].name).toBe('Imported task');

    // A malformed file is reported and leaves the data untouched
    const broken = new File(['{not json'], 'broken.json', { type: 'application/json' });
    await expect(window.importBackupFile(broken)).resolves.toBe(false);
    expect(window.state.routines[0].name).toBe('Imported task');
    expect(document.getElementById('backup-status').textContent).toContain('not a valid basa backup');

    // Nothing selected is a no-op
    await expect(window.importBackupFile(null)).resolves.toBe(false);
  });

  test('the import button opens the hidden file picker', () => {
    require('../../app.js');

    const input = document.getElementById('import-backup-file');
    const clickSpy = jest.spyOn(input, 'click').mockImplementation(() => {});
    document.getElementById('btn-import-backup').click();
    expect(clickSpy).toHaveBeenCalled();
    clickSpy.mockRestore();
  });

  test('choosing a file in the picker restores the backup and clears the input', async () => {
    require('../../app.js');

    const payload = JSON.stringify({
      app: 'basa',
      version: 1,
      data: { routines: [{ id: 7, name: 'Picked task', time: '12:00', category: 'routine', dosage: '', completed: false, completedTime: null }] }
    });

    const input = document.getElementById('import-backup-file');
    input.files = [new File([payload], 'basa-backup.json', { type: 'application/json' })];
    input.dispatchEvent(new Event('change'));

    // The FileReader resolves asynchronously, so wait for the restore to land
    for (let i = 0; i < 50 && window.state.routines[0].name !== 'Picked task'; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(window.state.routines[0].name).toBe('Picked task');
    expect(input.value).toBe('');
  });

  test('corrupted stored values fall back to the seed data', () => {
    window.localStorage.setItem('basa_routines', '{not json');
    require('../../app.js');
    expect(window.state.routines.length).toBe(3);
  });
});
