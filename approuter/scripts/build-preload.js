'use strict';
/**
 * Stage-time optimisation (run by `npm run stage`, never at dev time): bundles the UI's own modules and views into ONE
 * Component-preload.js, the format UI5 itself understands. Without it the browser fetches ~15 small files one after another
 * (Component -> views -> controllers -> fragments), each waiting for the previous one, across the C4C iframe and the approuter.
 * The staged index.html then drops the "componentPreload=off" switch the development copy needs (no bundle exists there).
 * Usage: node scripts/build-preload.js <staged resources dir>
 */
const fs = require('fs');
const path = require('path');

const dir = path.resolve(process.argv[2] || 'resources');
const NS = 'com/tss/pricing/c4c';
const modules = {};

function walk(d) {
  for (const name of fs.readdirSync(d)) {
    const full = path.join(d, name);
    if (fs.statSync(full).isDirectory()) { walk(full); continue; }
    const rel = path.relative(dir, full).split(path.sep).join('/');
    if (/Component-preload\.js$/.test(rel)) continue;
    // Code, views, fragments and the manifest travel in the bundle. Images, css, the sign-in page and i18n stay separate files.
    if (/\.(js|xml|json)$/.test(rel) && rel !== 'signin-done.html') {
      modules[`${NS}/${rel}`] = fs.readFileSync(full, 'utf8');
    }
  }
}
walk(dir);

fs.writeFileSync(path.join(dir, 'Component-preload.js'), `sap.ui.require.preload(${JSON.stringify(modules)});\n`);

const indexPath = path.join(dir, 'index.html');
if (fs.existsSync(indexPath)) {
  const html = fs.readFileSync(indexPath, 'utf8');
  fs.writeFileSync(indexPath, html.replace(/\s*' data-sap-ui-xx-componentPreload="off"' \+/, ''));
}
console.log(`Component-preload.js: ${Object.keys(modules).length} modules`);
