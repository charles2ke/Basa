# Vendored third-party libraries

| File | Library | Version | License |
| :--- | :--- | :--- | :--- |
| `pouchdb.min.js` | [PouchDB](https://pouchdb.com/) | 9.0.0 | Apache-2.0 |
| `tailwind.min.css` | [Tailwind CSS](https://tailwindcss.com/) | 3.4.19 | MIT |

PouchDB is a free and open source NoSQL document database that runs in the
browser on top of IndexedDB, which makes it a good fit for the mobile-first
basa dashboard (offline-first, syncable with CouchDB).

The file is copied verbatim from the `pouchdb` npm package (`dist/pouchdb.min.js`)
so the static site can be deployed to GitHub Pages without a bundler or a CDN.

`tailwind.min.css` is generated, not hand-edited: `npm run build:css` scans
`index.html`, `app.js` and `i18n.js` (see `tailwind.config.js`) and writes only the
utilities the app uses. Re-run it whenever you add or change Tailwind classes;
CI fails if the committed file is out of date.
