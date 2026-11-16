// P3A-02b: extract per-component EN→TR draft dictionaries into translation-catalog.json for
// `python manage.py import_translation_catalog`. Run manually: node scripts/extract-translations.mjs
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('../src/app/', import.meta.url).pathname;
const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) files.push(path);
  }
};
walk(root);

// Dictionaries are `const fooTurkish: ... = { "English": "Türkçe", ... };` with JSON-compatible string literals.
const block = /const\s+[A-Za-z]+Turkish\s*:[^=]+=\s*\{([\s\S]*?)\n\};/g;
const pair = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*"),?\s*$/;
const rows = [];
const seen = new Set();
for (const file of files) {
  const source = relative(root, file);
  const surface = source.startsWith('public/') ? 'public' : 'app';
  for (const match of readFileSync(file, 'utf8').matchAll(block)) {
    for (const line of match[1].split('\n')) {
      const found = pair.exec(line);
      if (!found) continue;
      const en = JSON.parse(found[1]), tr = JSON.parse(found[2]);
      const key = `${surface}\u0000${en}`;
      if (seen.has(key) || !en.trim() || !tr.trim()) continue;
      seen.add(key);
      rows.push({ surface, source, en, tr });
    }
  }
}
writeFileSync(new URL('../translation-catalog.json', import.meta.url), JSON.stringify(rows, null, 1) + '\n');
console.log(`${rows.length} strings from ${files.length} files`);
