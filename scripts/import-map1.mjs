#!/usr/bin/env node
/**
 * Replace map 1 with a fresh export from the map studio.
 *
 *   node scripts/import-map1.mjs <path to the studio's map json> [studio folder]
 *
 * Rewrites `src/shared/world/maps/studio/map1.data.ts` from the file and copies every model
 * file it places into `public/models/studio`, keeping the studio's folders. Nothing else needs
 * touching: the importer, the instancing and the registry read what this writes.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = process.argv[2];
if (source === undefined) {
  console.error('usage: node scripts/import-map1.mjs <map.json> [studio folder]');
  process.exit(1);
}
const studio = process.argv[3] ?? path.resolve(path.dirname(source), '..');
const raw = JSON.parse(readFileSync(source, 'utf8'));

const head = `/**
 * The studio's first map, as the file the studio wrote (${raw.mapId}, "${raw.mapName}").
 *
 * Data and nothing else: \`map1.ts\` runs it through \`importBuilderMap\`. Kept exactly as exported
 * so a newer export of the same map replaces this file without any edit.
 * Written by \`scripts/import-map1.mjs\`.
 */

export const MAP1_RAW: unknown = `;
writeFileSync(path.join(ROOT, 'src/shared/world/maps/studio/map1.data.ts'), `${head}${JSON.stringify(raw)};\n`);

const urls = new Set();
for (const o of raw.objects ?? []) {
  if (o.type !== 'custom_model') continue;
  const u = o.bakedUrl || o.modelUrl;
  if (u) urls.add(u);
}
let copied = 0;
const missing = [];
for (const u of urls) {
  const rel = decodeURIComponent(u).replace(/^\/models\//, '');
  const from = path.join(studio, 'models', rel);
  if (!existsSync(from)) {
    missing.push(u);
    continue;
  }
  const to = path.join(ROOT, 'public/models/studio', rel);
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, to);
  copied++;
}
console.log(`map written; ${copied} model file(s) copied${missing.length > 0 ? `; MISSING: ${missing.join(', ')}` : ''}.`);
