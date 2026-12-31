/** @type {import('tailwindcss').Config} */
// Compiles the Tailwind utilities used by the app into vendor/tailwind.min.css
// (run `npm run build:css` after adding new utility classes).
module.exports = {
  content: ['./index.html', './app.js', './i18n.js', './care-ui.js'],
  theme: {
    extend: {},
  },
  plugins: [],
};
