# Contributing

Use Node.js 24 and run `npm ci`. Run `npm run build:css` after changing Tailwind
classes in `index.html`, `app.js`, or `i18n.js`, and commit the generated CSS.
Before opening a pull request, run `npm run test:coverage` and
`npm run test:e2e` (install Chromium with `npx playwright install --with-deps chromium`).
Do not include real health records or credentials in contributions.

Report security issues privately as described in [SECURITY.md](SECURITY.md).
