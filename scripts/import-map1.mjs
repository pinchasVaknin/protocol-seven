#!/usr/bin/env node
/**
 * Replace map 1 with a fresh export from the map studio.
 *
 *   node scripts/import-map1.mjs <path to the studio's map json> [studio folder]
 *
 * Rewrites `src/shared/world/maps/studio/map1.data.ts` from the file and copies every model
 * file it places into `public/models/studio`, keeping the studio's folders. Nothing else needs
 * touching: the importer, the instancing and the registry read what this writes.
 *
 * `public/models/studio` is left holding exactly what the export places and nothing else. It
 * used to be copy-only, so a model the author deleted in the studio stayed on disk and went
 * on being shipped to every player -- a file nothing references is a download nobody needs.
 * Only that folder is swept, and only this importer writes to it.
 *
 * The map's name is the export's: `displayName`, or `mapName` when there is no Latin one.
 * Renaming a map in the studio is the whole of renaming it in the game.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
const STUDIO_MODELS = path.join(ROOT, 'public/models/studio');
let copied = 0;
const missing = [];
const placed = new Set();
for (const u of urls) {
  const rel = decodeURIComponent(u).replace(/^\/models\//, '');
  const from = path.join(studio, 'models', rel);
  if (!existsSync(from)) {
    missing.push(u);
    continue;
  }
  const to = path.join(STUDIO_MODELS, rel);
  placed.add(path.resolve(to));
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, to);
  copied++;
}

/**
 * Everything under `dir` that this export did not place, gone, and the folders it emptied
 * with it. Answers how many files it removed.
 *
 * A file the studio could not give us is *not* pruned: `missing` already reports it, and
 * deleting the copy on disk would turn a warning into a map with a hole in it.
 */
function prune(dir) {
  if (!existsSync(dir)) return 0;
  let gone = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const here = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      gone += prune(here);
      if (readdirSync(here).length === 0) rmdirSync(here);
      continue;
    }
    if (placed.has(path.resolve(here))) continue;
    unlinkSync(here);
    gone++;
  }
  return gone;
}
/**
 * Swept only when the export actually placed something.
 *
 * An export with no models at all is a broken export far more often than it is a map that
 * stopped using models, and sweeping on one empties the folder for every map that follows.
 * A missing file blocks it for the same reason: see `prune`.
 */
const canSweep = missing.length === 0 && copied > 0;
const swept = canSweep ? prune(STUDIO_MODELS) : -1;

const parts = [`map "${raw.displayName || raw.mapName}" written`, `${copied} model file(s) copied`];
if (swept >= 0) parts.push(`${swept} stale file(s) removed`);
else if (copied === 0) parts.push('NOTHING SWEPT: this export places no model at all');
else parts.push('nothing swept, because a file was missing');
if (missing.length > 0) parts.push(`MISSING: ${missing.join(', ')}`);
console.log(`${parts.join('; ')}.`);
