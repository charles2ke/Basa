# Basa

[![Sponsor](https://img.shields.io/badge/Sponsor-charles2ke-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/charles2ke)

**Home, Ghar, Bari** - an elder care circle dashboard for families looking after an ageing parent.

Basa is a single-page, offline-first web app: no server, no account and care records stay on the
device. Open `index.html` (or the live demo) and everything - routines, vitals, care notes, vault
records and profiles - is stored locally in the browser. The only exception is an outbound
IP-based country lookup used to show the correct local emergency numbers (see [Privacy](#privacy)).

For families or care teams who want to share one care record across several devices, Basa also
ships an optional self-hosted backend (TypeScript + Express + SQLite, Docker-ready) - see
[Backend API](#backend-api). The static site keeps working without it.

## Contents

- [Live Demo](#live-demo)
- [Quick Start](#quick-start)
- [Everyday Use](#everyday-use)
- [Accessibility & Keyboard](#accessibility--keyboard)
- [Features](#features)
- [Shared Care Circle](#shared-care-circle)
- [Backend API](#backend-api)
- [Project Structure](#project-structure)
- [Testing](#testing)
- [Data Storage](#data-storage)
- [Privacy](#privacy)
- [Screenshots](#screenshots)

## Live Demo
<!-- LIVE_DEMO_START -->
🚀 **Live site:** https://charles2ke.github.io/Basa/

**Latest deployment run:** https://github.com/charles2ke/Basa/actions/runs/52252463582
<!-- LIVE_DEMO_END -->

## CI/CD Status
<!-- BUILD_STATUS_START -->
![Build Status](https://github.com/charles2ke/basa/actions/workflows/ci.yml/badge.svg)

**Last Automated Update:** Mon, 28 Dec 2026 08:03:35 GMT
<!-- BUILD_STATUS_END -->

## Test Coverage Metrics
<!-- COVERAGE_START -->
![Coverage](https://img.shields.io/badge/Coverage-98.38%25-brightgreen)

| Metric | Total | Covered | Percentage |
| :--- | :---: | :---: | :---: |
| **Lines** | 1675 | 1648 | 98.38% |
| **Statements** | 1833 | 1768 | 96.45% |
| **Functions** | 229 | 218 | 95.19% |
| **Branches** | 902 | 785 | 87.02% |
<!-- COVERAGE_END -->

## Quick Start

No build step is required to run the app - it is plain HTML, CSS and JavaScript, and the Tailwind
utilities are precompiled into `vendor/tailwind.min.css` (no CDN at runtime).

```bash
git clone https://github.com/charles2ke/basa.git
cd basa
npm install          # only needed for the test tooling
npm run serve        # serves the app on http://localhost:8080
```

Then open <http://localhost:8080> in a modern browser (Chrome, Edge, Firefox or Safari).
Opening `index.html` directly from disk also works, although the offline PouchDB store is more
reliable when the page is served over `http://`.

**Requirements:** Node.js 20+ is only needed for `npm run serve`, `npm run build:css` and the test
suites; the app itself needs nothing but a browser.

**Changing styles:** after adding or changing Tailwind utility classes in `index.html`, `app.js` or
`i18n.js`, run `npm run build:css` and commit the regenerated `vendor/tailwind.min.css`. CI fails if
it is out of date.

## Everyday Use

1. **Set up profiles first.** Open the hamburger drawer and fill in *Parent Setup* and
   *Child / Caregiver Setup*. Several parents and several caregivers can be added and switched
   between.
2. **Add routines and medication** on the *Medication & Routines* tab; overdue or imminent items
   surface at the top of the dashboard and in the amber header badge.
3. **Log vitals** manually or import an Apple Health / Samsung Health export. (Google Fit, Garmin and
   Whoop are simulated.)
4. **Switch to Parent View** (header toggle) for the larger, elderly-friendly layout.
5. **Export a backup** from the drawer before switching devices or clearing browser data.

Every action now confirms itself with a small toast in the corner of the screen rather than a
blocking pop-up dialog.

## Accessibility & Keyboard

- **Skip link:** press `Tab` on load to reveal *Skip to main content* and jump past the header.
- **Navigation drawer:** the hamburger drawer traps `Tab` / `Shift+Tab` while open, closes on
  `Esc` or a backdrop click, and returns focus to the hamburger button afterwards.
- **Focus rings:** every button, link and field shows a high-contrast indigo focus outline when
  reached with the keyboard.
- **Announcements:** toasts render inside an `aria-live` region so screen readers read them out.
- **Reduced motion:** the bouncing SOS button and pulsing badges stop animating when the
  operating system requests reduced motion.
- **Parent View:** larger type, bigger touch targets and simplified controls for the parent.
- **Languages & theme:** English, Hindi and Bengali plus light/dark mode, remembered per device.

## Features
- **Ambient Telemetry (simulated)**: A demonstration of motion, temperature and environmental status. No sensor is connected; see [Simulated data](#simulated-data).
- **Geofencing (simulated)**: A demonstration of a safe boundary with a wandering simulation. No real location is read.
- **Elder Care Circle**: Collaborative platform for scheduling appointments, routines tracking, and caregiver logs sharing.
- **Wearable Sync (simulated)**: Google Fit, Garmin and Whoop on the Vitals tab produce made-up readings, labelled as simulated. They never replace typed readings and are left out of reports.
- **Apple Health / Samsung Health Import**: Real readings from an exported file, read on the device ([details](#health-file-import)).
- **Help & Journal, Refills & Reports, Reminders & Privacy**: Help requests, wellness journal, starter plans, stock warnings, printable reports, calendar export, notifications, encrypted backup and app lock ([details](#shared-care-circle)).
- **Medication Reminders**: The dashboard overview lists every pending routine that is overdue or due within the next hour, and an amber counter in the header links straight to the daily schedule.
- **Backup & Restore**: Export every on-device record to a timestamped JSON file from the hamburger menu, and import it again on another browser or device.
- **Medical Vault**: A searchable list of health reports, prescriptions and insurance documents with optional expiry warnings. It records document details, is not encrypted on the device, and does not store the file itself.
- **Wellness Games**: Brain-training matching games for cognitive engagement.
- **Hamburger Navigation**: The main navigation lives in an off-canvas drawer opened from the header hamburger button on every screen size.
- **Setup Pages**: Dedicated Parent Setup and Child/Caregiver Setup pages for profiles, contacts and alert preferences.
- **Languages**: The whole interface can be switched between English, Hindi (हिन्दी) and Bengali (বাংলা) from the language picker in the hamburger menu; the choice is remembered on the device.
- **Dark & Light Mode**: A toggle in the hamburger menu switches between the light and dark colour scheme, also remembered between visits.
- **Multiple Profiles**: Both setup pages keep a list of profiles, so several parents and several children/caregivers can be added, switched between and removed.
- **Local Emergency Numbers**: Police, ambulance and fire numbers resolved from the visitor's IP location, with a manual country override. Each card is a `tel:` link, so tapping one opens the phone dialler on mobile.
- **Offline NoSQL Storage**: All data is stored on-device in [PouchDB](https://pouchdb.com/), a free and open source NoSQL document database backed by IndexedDB.
- **Mobile Friendly**: Fully responsive layout with stacked cards and touch-friendly controls.
- **Toast Confirmations**: Saving a routine, vital, note, vault record or backup confirms with a dismissible toast in an `aria-live` region instead of a blocking dialog.
- **Keyboard & Screen Reader Friendly**: Skip-to-content link, focus-trapped navigation drawer, visible focus rings and `prefers-reduced-motion` support.

## Shared Care Circle

Everything here is optional. With it switched off, Basa stays offline and account-free, and the only
outbound request is the country lookup.

| Feature | Where | Notes |
| :--- | :--- | :--- |
| Sync between devices | A [Basa server](#backend-api) you run | Ticked doses, help requests, journal and stock are merged, so a taken dose never becomes untaken because of an older copy. Only an explicit undo reopens it. Other collections: the newest version wins. |
| Sharing without a server | Reminders & Privacy | Send an encrypted backup and open it with **Combine with the records on this device**. Records deleted on only one side can come back. |
| Reminders | Reminders & Privacy | With push set up on the server they arrive while Basa is closed. Without it they only appear while Basa is open; the `.ics` file with alarms covers the closed case. |
| Missed-dose escalation | Reminders & Privacy | One notification per dose after the grace period (5-720 minutes), sent to devices that turned on missed-dose alerts under the contact's name. |
| Encrypted backup | Reminders & Privacy | AES-256-GCM, key from the passphrase via PBKDF2. A lost passphrase cannot be recovered. |
| App lock | Reminders & Privacy | PIN, optionally fingerprint or face. This is a screen lock: on-device records are not encrypted. |
| Refills, adherence, reports, `.ics` | Refills & Reports | "Print or Save as PDF" uses the browser's print dialog. The calendar file is a one-time copy, not a live subscription. |
| Help requests, wellness journal, starter plans | Help & Journal | The starter plans are general checklists, not medical advice, and never add medicines. |

The routine checklist starts fresh every day. Between midnight and 04:00, ticking a dose scheduled at
20:00 or later counts for the day before.

### Health file import

- **Apple Health:** Health app > profile picture > *Export All Health Data*, unzip, choose `export.xml`.
- **Samsung Health:** *Download personal data*, choose the CSV files. The parser follows the known column
  names and has not been checked against real exports.

There is no live connection: Apple and Samsung offer none to web pages. The vitals list keeps ten readings.

### Simulated data

Ambient telemetry, the geofence and the Google Fit, Garmin and Whoop connections are demonstrations and
are labelled *simulated* in the app. **Do not rely on them for safety.** Real input would need:

- **Home sensors:** motion, door or temperature sensors with a hub (such as Home Assistant) that posts
  readings to an authenticated endpoint added to `server/`, plus an alert when a sensor goes silent.
- **Location:** a GPS tracker or a native phone app with background-location permission and the parent's
  consent. A web page cannot read location while it is closed.
- **Wearables:** a developer account and OAuth integration for each vendor, with the secrets on a server.

The SOS button shows an alert in Basa and the local emergency number. It does not call or message anyone.

## Backend API

The optional backend in `server/` lets several devices share the same care record. It is written in
TypeScript, runs on Node.js 24 LTS (>= 22.18 works) without a build step, and uses:

| Concern | Technology |
| :--- | :--- |
| HTTP framework | [Express 5](https://expressjs.com/) |
| Persistence | SQLite via Node's built-in `node:sqlite` (WAL mode, one row per collection) |
| Validation | [Zod](https://zod.dev/) schemas for keys and request bodies |
| Security | [Helmet](https://helmetjs.github.io/) headers + CSP, rate limiting, body-size limit, shared-secret API token |
| Logging | Structured JSON logs with [pino](https://getpino.io/) (Authorization headers redacted) |
| Packaging | `Dockerfile` (non-root, health check) and `docker-compose.yml` |
| Tests | `node:test` + [supertest](https://github.com/ladjs/supertest), type-checked with `tsc` |

```bash
cd server
npm install
BASA_API_TOKEN=change-me npm start      # http://127.0.0.1:3000 (frontend + API)

# or with Docker
BASA_API_TOKEN=change-me docker compose up --build
```

The server serves the frontend itself and adds `<meta name="basa-api" content="api/v1">` to
`index.html`. Only when that tag is present does `db.js` sync with the API, so the GitHub Pages
build and `npm run serve` stay fully offline and never contact a server.

**How sync works:** every collection (routines, vitals, care notes, ...) is one document with an
`updatedAt` timestamp. Writes still land in PouchDB and the `localStorage` mirror first. When the
page loads, `db.js` pulls the server copy when the token is not locked: on a browser's first sync
the server copy wins, after that the newest `updatedAt` wins in both directions and local changes
made offline are pushed back. Writes are only pushed after that merge, and unchanged values are not
re-sent. Sync does not need PouchDB
(browsers without IndexedDB sync through the `localStorage` mirror), and after startup the app pulls
again every 60 seconds while the tab is visible, when the tab regains focus and when the browser comes
back online; views are only re-rendered when the server copy actually changed.

Ticked doses, help requests, journal entries and stock (`doseLog`, `helpRequests`, `wellnessJournal`,
`medStock`) are the exception: both sides merge them entry by entry instead of picking one copy.

**Push reminders:** off until all three VAPID variables are set. Create a key pair once and keep it,
because new keys invalidate every registered device:

```bash
cd server
npx web-push generate-vapid-keys
```

The app must be served over HTTPS (or localhost). On iPhone and iPad, Basa must first be added to the
home screen. Notification text (medicine name and time) travels encrypted through the push service of
the browser vendor. Each device then opts in under **Reminders & Privacy**.

**Authentication:** when `BASA_API_TOKEN` is set, every `/api/v1` request must send it in the
`Authorization` header. In the browser, open the menu and enter it under **Server Sync** (this
section only appears when the app is served by the API). Enter the token and a user-chosen
strong, unique passphrase, then select **Save Token**. The token is encrypted in this browser's
`localStorage`; the passphrase is not stored. Encryption requires browser Web Crypto in a secure
context (HTTPS or localhost) and available browser storage. On each reload, enter the passphrase and select
**Unlock Token** before syncing. **Clear Token** removes it from this device. The status line
reports whether the token is locked or the last sync succeeded or failed.

When storage permits, an older plaintext token is removed at load and, when browser crypto is
available, retained in memory only for the current session; enter it again with a passphrase to
save it encrypted.
Weak passphrases leave the encrypted token vulnerable to offline guessing by someone who obtains
the stored data. Encryption does not protect against malicious same-origin JavaScript, which can
capture the passphrase or access the token while unlocked. A lost passphrase cannot be recovered:
clear the stored token and save it again with a new passphrase. Serve the app over HTTPS (for
example behind a reverse proxy) whenever it is reachable from other machines.

| Endpoint | Description |
| :--- | :--- |
| `GET /api/health` | Liveness/readiness, including a database check (no token needed). |
| `GET /api/v1/collections` | Every collection as `{ key: { value, updatedAt } }`. |
| `GET /api/v1/collections/:key` | One collection. |
| `PUT /api/v1/collections/:key` | Body `{ value, updatedAt }`; `409` returns the newer stored copy. |
| `DELETE /api/v1/collections/:key` | Remove a collection. |
| `GET /api/v1/push` | `{ publicKey, contacts }`; `publicKey` is `null` while push is off. |
| `PUT` / `DELETE /api/v1/push/subscription` | Register or remove a device. |
| `POST /api/v1/push/test` | Send a test notification to a registered device. |

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Listen address (the Docker image uses `0.0.0.0`). |
| `BASA_API_TOKEN` | *(unset)* | Shared secret for `/api/v1`; without it the API is unauthenticated. The Docker image requires it when listening on a non-loopback address. |
| `BASA_DB_PATH` | `server/data/basa.sqlite` | SQLite file (`/data/basa.sqlite` in Docker). |
| `BASA_STATIC_DIR` | repository root | Where the frontend files are; set to an empty string for API-only mode. |
| `BASA_BODY_LIMIT` | `5mb` | Maximum JSON request size. |
| `BASA_RATE_LIMIT` | `300` | Requests per client per minute on `/api`. |
| `TRUST_PROXY` | `false` | Set to `true` behind one reverse proxy so rate limiting sees client IPs. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | *(unset)* | Key pair for push reminders. |
| `VAPID_SUBJECT` | *(unset)* | Contact for push services: a `mailto:` or `https:` address. |
| `BASA_PUSH_HOSTS` | *(unset)* | Extra push service hosts, comma-separated. Those of Chrome, Edge, Firefox and Safari are built in. |
| `LOG_LEVEL` | `info` | pino log level. |

## Project Structure

| Path | Purpose |
| :--- | :--- |
| `index.html` | Entire markup: header, navigation drawer and every tab panel. |
| `app.js` | Application state, rendering and all interaction handlers. |
| `care.js` | Shared rules for doses, merging, reminders, reports and encryption, used by the browser and the server. |
| `care-ui.js` | Help & Journal, Refills & Reports, Reminders & Privacy and the app lock. |
| `sw.js` | Service worker for push notifications; registered only after opting in, caches nothing. |
| `manifest.webmanifest`, `icon.svg` | Home-screen installation, which iPhone needs for push. |
| `db.js` | `BasaDB` persistence wrapper (PouchDB + `localStorage` mirror). |
| `i18n.js` | English / Hindi / Bengali dictionaries keyed by the English phrase. |
| `styles.css` | Custom styles on top of Tailwind: drawer, toasts, dark mode, parent view. |
| `vendor/` | Self-hosted third-party assets: PouchDB and the compiled `tailwind.min.css`. |
| `tailwind.config.js`, `tailwind.input.css` | Source for `npm run build:css`. |
| `tests/unit` | Jest + JSDOM unit tests for `app.js`, `care.js`, `care-ui.js` and `db.js`. |
| `tests/e2e` | Playwright end-to-end and responsive layout tests. |
| `scripts/update-readme.js` | CI helper that refreshes the badges and metrics above. |
| `server/` | Optional backend: TypeScript + Express REST API with SQLite storage ([Backend API](#backend-api)). |
| `Dockerfile`, `docker-compose.yml` | Container image running the backend and serving the frontend. |

## Testing

```bash
npm test             # Jest unit tests (JSDOM)
npm run test:coverage  # unit tests with a coverage report in coverage/
npm run test:e2e     # Playwright end-to-end tests (starts the dev server automatically)
npm run build:css    # regenerate vendor/tailwind.min.css after changing Tailwind classes

cd server
npm test             # backend API tests (node:test + supertest)
npm run typecheck    # TypeScript type check of the backend
```

Playwright browsers are installed once with `npx playwright install --with-deps chromium`.
The GitHub Actions pipeline checks that the compiled CSS is current, runs the unit tests with
coverage, type-checks and tests the backend, runs the Playwright suite, and only then deploys to GitHub Pages and rewrites the badge
sections of this file. Coverage output in `coverage/` is generated locally and is not committed.

## Data Storage
State is persisted through `db.js`, a thin wrapper around PouchDB (Apache-2.0, vendored in `vendor/pouchdb.min.js`). Each collection - routines, vitals, care events, notes, vault documents, geofence settings, parent/child profile lists and the detected emergency location - is stored as its own document. A synchronous `localStorage` mirror keeps the first paint instant and acts as a fallback when IndexedDB is unavailable; per-key write timestamps prevent an older database document from overwriting a newer local write.

## Privacy

The hosted site has no backend. Records live in the browser's IndexedDB (with a `localStorage` mirror) and
are only shared when *you* export a backup file. The only outbound request is an IP-based country
lookup used to show the correct local emergency numbers, and that can be overridden manually.
If you run the optional [backend](#backend-api) yourself, records are additionally stored in its
SQLite database so your other devices can load them. If you also turn on push reminders, encrypted
notifications pass through your browser vendor's push service; nothing else goes to a third party.

A Content-Security-Policy in `index.html` allows only same-origin scripts and styles and restricts
network access to that lookup (`https://ipapi.co`). Text from forms and imported backup files is
HTML-escaped before it is rendered, so a crafted backup cannot inject markup or scripts.

## Screenshots

### Dashboard Overview
Daily snapshot of your parent's status: simulated ambient telemetry, safety alerts, medication routines, and the SOS panic protocol.

![Overview dashboard](docs/screenshots/overview.png)

### Medication & Routines
Daily medication and routine checklists with completion progress bars.

![Scheduler](docs/screenshots/scheduler.png)

### Vitals Tracker
Blood pressure, pulse, glucose, and temperature logging with SVG trend charts and a historic readings table. Google Fit, Garmin and Whoop can be connected from the same tab; these connections are simulated and **Sync Now** adds readings labelled as such.

![Vitals trends](docs/screenshots/vitals.png)

### Care Team Hub
Shared caregiver workspace for coordinating appointments, shift notes, and live caregiver updates.

![Care team workspace](docs/screenshots/careteam.png)

### Medication & Routine Reminders
Pending routines that are overdue or due within the next hour are surfaced at the top of the overview, each with a one-tap **Mark Taken** button. When something is overdue an amber **Reminders** badge appears in the header and jumps to the daily schedule.

![Medication and routine reminders](docs/screenshots/reminders.png)

### Backup & Restore
**Export Backup** in the hamburger drawer downloads every routine, vital, care note, vault record, profile and preference as a single JSON file; **Import Backup** restores that file onto any device. Nothing is uploaded anywhere - the data never leaves the browser.

![Backup and restore controls](docs/screenshots/backup-restore.png)

### Toast Confirmations & Skip Link
Saving a routine, vital, care note, vault record or backup confirms with a dismissible toast in the
corner of the screen (announced through an `aria-live` region) instead of a blocking dialog. Pressing
`Tab` on load reveals the *Skip to main content* link.

| Toast confirmation | Skip to main content |
| :---: | :---: |
| ![Toast confirmation](docs/screenshots/toast-notification.png) | ![Skip link](docs/screenshots/skip-link.png) |

### Medical Vault
Categorized, searchable archive of health reports, prescriptions, and insurance documents.

![Medical vault](docs/screenshots/vault.png)

### Geofence Alerts
Configurable safe-zone radius with a wandering simulation. No real location is used.

![Geofencing and alerts](docs/screenshots/geofence.png)

### Wellness & Voice
Brain-training memory match game plus live speech-to-text voice commands (Web Speech API) for hands-free routine updates, with a typed fallback.

![Wellness games](docs/screenshots/wellness.png)

### Help & Journal
Help requests that others can claim, a wellness journal and starter care plans.

![Help and journal](docs/screenshots/care-circle.png)

### Refills & Reports
Medicine stock, doses taken and missed, printable reports and the calendar file.

![Refills and reports](docs/screenshots/refills-reports.png)

### Reminders & Privacy
Reminders, missed-dose escalation, encrypted backup and app lock.

![Reminders and privacy](docs/screenshots/reminders-privacy.png)

![App lock](docs/screenshots/app-lock.png)

### Languages (English, Hindi, Bengali)
The language picker in the hamburger drawer translates the interface into Hindi (हिन्दी) or Bengali (বাংলা); untranslated phrases fall back to English.

![Hindi interface](docs/screenshots/language-hindi.png)

### Dark Mode
A toggle in the hamburger drawer switches the whole dashboard between the light and dark colour scheme.

![Dark mode dashboard](docs/screenshots/dark-mode.png)

### Hamburger Navigation
The main navigation, language picker and dark mode toggle are tucked behind the header hamburger button and slide in as a drawer, closing on selection, backdrop click, or `Esc`.

![Hamburger navigation drawer](docs/screenshots/hamburger-menu.png)

### Parent Setup
Capture the parent's identity, home address, medical background and accessibility preference.

![Parent setup page](docs/screenshots/setup-parent.png)

### Child / Caregiver Setup
Caregiver contact details, a backup contact, and per-channel alert preferences.

![Child setup page](docs/screenshots/setup-child.png)

### Local Emergency Numbers
Police, ambulance and fire numbers for the country detected from the visitor's IP address, with a manual override. Tapping a card dials the number on mobile devices.

![Emergency numbers card](docs/screenshots/emergency-numbers.png)

### Mobile & Responsive Layout
The dashboard adapts from phones to desktops: the header wraps into compact rows, the sidebar becomes a horizontally scrollable tab strip, cards stack into a single column, and wide tables scroll horizontally instead of breaking the page.

| Overview (mobile) | Vitals (mobile) |
| :---: | :---: |
| ![Mobile overview](docs/screenshots/mobile-overview.png) | ![Mobile vitals tracker](docs/screenshots/mobile-vitals.png) |

The same hamburger drawer is used on phones:

![Mobile hamburger navigation](docs/screenshots/mobile-hamburger.png)
