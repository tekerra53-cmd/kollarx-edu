// Regenerates src/portal-html.ts from web/index.html so the portal can be bundled
// into runtimes without a filesystem (Cloudflare Workers). Run: node scripts/bundle-web.mjs
import { readFileSync, writeFileSync } from 'node:fs';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const out = '// AUTO-GENERATED from web/index.html by scripts/bundle-web.mjs. Do not edit by hand.\n' +
  `export const portalHtml: string = ${JSON.stringify(html)};\n`;
writeFileSync(new URL('../src/portal-html.ts', import.meta.url), out);
console.log(`wrote src/portal-html.ts (${html.length} bytes of HTML)`);