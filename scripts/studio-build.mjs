#!/usr/bin/env node
/**
 * The map studio's models, compressed (2026-12-15).
 *
 * `import-map1.mjs` copies the studio's models into `public/models/studio` byte for byte. The
 * studio is an authoring tool and its models are authoring assets: Crownstone's 38 files are
 * **92.7 MB to download and 1,618 MB of texture memory**, against Foundry's 277 MB for a whole
 * map. 220 of the 251 images are 1024 or larger and 24 are 2048, on models like a fence pillar
 * of 932 triangles that carries two 2048 maps. Nothing in the game asked for that resolution;
 * nothing in the pipeline took it away either, because `public/models/studio` was the one model
 * folder with no build step and no gate. `prop-build.mjs` has taken crates to 512 WebP since
 * September for exactly this reason. This is that pass, for the studio's folder.
 *
 * ## What it does not touch
 *
 * **Geometry.** Not a vertex, not an index, not a node, not a transform. The importer reads
 * placements out of `map1.data.ts` and matches them to these files by URL; a re-welded mesh or
 * a renamed node would be a different model. Only `dedup` runs, and only over textures and
 * accessors a file repeats inside itself.
 *
 * **Any PBR map.** Base colour, normal, metallic-roughness, occlusion and emissive all survive
 * at the resolution of their tier. Dropping a map is not compression, it is a different model:
 * `MapModels.ts` reads all of them.
 *
 * ## The two tiers
 *
 * A building is looked at across a lane and walked up to; a fence post, a crate and a tree are
 * scenery you pass. So `buildings/` keeps 1024 and everything else goes to 512 — the same
 * argument `prop-build.mjs` makes for crates, applied by folder rather than per file so that a
 * model added to the studio tomorrow lands in a tier without anybody deciding.
 *
 * **`perimeter/border_houses/` is scenery, on purpose.** Six houses that were 574 of the 912 MB
 * left after the first pass (63%) and stand in the ring at 48-54 m of a 120 m map, each with a
 * single hitbox: a solid block nobody can enter, where `buildings/` carries 1,078 hitboxes for
 * eight placements because those are fought inside. The human, 2026-12-15: *"first 512"*.
 *
 * `resize` treats the numbers as maxima and keeps aspect, so a 2048x512 trim strip becomes
 * 1024x256 rather than being squared.
 *
 * ## Why two WebP passes
 *
 * Quality 85 on a colour map is invisible. Quality 85 on a **normal** map is not: the channels
 * are a vector, not a picture, and blocking in them shows up as shading that crawls. The data
 * maps -- normal, metallic-roughness, occlusion -- go at 95, which costs a few hundred KB over
 * the whole map and keeps the lighting clean. `--slots` means each image is encoded once.
 *
 * ## Running it
 *
 *   node scripts/studio-build.mjs [studio folder]          every model the map places
 *   node scripts/studio-build.mjs --dry-run                what it would do, and the totals
 *
 * The studio folder defaults to `../../Map_Builder`, beside this repository's parent. Order
 * matters: `import-map1.mjs` first, then this. `check-studio.mjs` fails the build when the
 * folder holds a model this pass has not been over, so an import that forgets it is caught.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { glbImages, readGlb } from './glb-images.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'public/models/studio');
const MAP_DATA = path.join(ROOT, 'src/shared/world/maps/studio/map1.data.ts');
const DEFAULT_STUDIO = path.resolve(ROOT, '../../Map_Builder');

const CLI = '@gltf-transform/cli@4.5.0';
const NPX_CLI = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npx-cli.js');

/**
 * The tiers, longest side in pixels, most specific prefix first.
 *
 * A path that matches nothing falls to `SCENERY_SIDE`: a new folder is scenery until somebody
 * says otherwise, which is the safe way round -- a building that lands at 512 by mistake is a
 * soft wall, a crate that lands at 1024 is 15 MB of texture memory nobody notices.
 */
export const BUILDING_SIDE = 1024;
export const SCENERY_SIDE = 512;
export const TIERS = [['buildings/', BUILDING_SIDE]];

/** Colour at 85 is invisible; a normal map at 85 is not. See the banner. */
const COLOUR_QUALITY = 85;
const DATA_QUALITY = 95;
const COLOUR_SLOTS = '{baseColorTexture,emissiveTexture}';
const DATA_SLOTS = '{normalTexture,metallicRoughnessTexture,occlusionTexture}';

/** The longest side allowed for a model at this path. */
export function sideFor(rel) {
  const unix = rel.split(path.sep).join('/');
  for (const [prefix, side] of TIERS) {
    if (unix.startsWith(prefix)) return side;
  }
  return SCENERY_SIDE;
}

/**
 * Every model the map places, as a path relative to the models folder.
 *
 * Read out of `map1.data.ts` rather than off the disk for the same reason `import-map1.mjs`
 * sweeps the folder: the export is what decides which files exist, and a file the map stopped
 * placing is a file nothing should spend a build on.
 */
export function placedModels() {
  const source = readFileSync(MAP_DATA, 'utf8');
  const raw = JSON.parse(source.slice(source.indexOf('{"schema"'), source.lastIndexOf('}') + 1));
  const urls = new Set();
  for (const o of raw.objects ?? []) {
    if (o.type !== 'custom_model') continue;
    const u = o.bakedUrl || o.modelUrl;
    if (u) urls.add(decodeURIComponent(u).replace(/^\/models\//, ''));
  }
  return [...urls].sort();
}

function run(args) {
  execFileSync(process.execPath, [NPX_CLI, '--yes', CLI, ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
}

/** Texture memory a file costs on the GPU: every image at RGBA, plus a third for its mips. */
function vramBytes(file) {
  let bytes = 0;
  for (const im of glbImages(readGlb(file))) bytes += im.width * im.height * 4 * 1.333;
  return bytes;
}

function buildOne(rel, studio, work) {
  const from = path.join(studio, 'models', rel);
  const to = path.join(OUT_DIR, rel);
  const side = sideFor(rel);
  const stem = rel.split('/').join('_').replace(/\.glb$/, '');

  const deduped = path.join(work, `${stem}.dedup.glb`);
  run(['dedup', from, deduped]);
  const resized = path.join(work, `${stem}.resize.glb`);
  run(['resize', deduped, resized, '--width', String(side), '--height', String(side)]);
  const colour = path.join(work, `${stem}.colour.glb`);
  run(['webp', resized, colour, '--quality', String(COLOUR_QUALITY), '--slots', COLOUR_SLOTS]);

  mkdirSync(path.dirname(to), { recursive: true });
  run(['webp', colour, to, '--quality', String(DATA_QUALITY), '--slots', DATA_SLOTS]);
  return { rel, side, before: statSync(from).size, after: statSync(to).size, vram: vramBytes(to) };
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const studio = args.find((a) => !a.startsWith('--')) ?? DEFAULT_STUDIO;
  if (!existsSync(path.join(studio, 'models'))) {
    console.error(`no models folder at ${path.join(studio, 'models')} — pass the studio's folder as the argument.`);
    process.exit(2);
  }

  const models = placedModels();
  const missing = models.filter((rel) => !existsSync(path.join(studio, 'models', rel)));
  if (missing.length > 0) {
    console.error(`the studio does not hold ${missing.length} model(s) the map places:\n  ${missing.join('\n  ')}`);
    process.exit(2);
  }

  if (dryRun) {
    let before = 0;
    for (const rel of models) {
      const bytes = statSync(path.join(studio, 'models', rel)).size;
      before += bytes;
      console.log(`  ${String(sideFor(rel)).padStart(4)}px  ${(bytes / 1048576).toFixed(2).padStart(6)} MB  ${rel}`);
    }
    console.log(`\n${models.length} model(s), ${(before / 1048576).toFixed(1)} MB in the studio. Nothing written.`);
    return;
  }

  const work = mkdtempSync(path.join(tmpdir(), 'studio-build-'));
  const rows = [];
  try {
    for (const [i, rel] of models.entries()) {
      process.stderr.write(`[${i + 1}/${models.length}] ${rel}\n`);
      rows.push(buildOne(rel, studio, work));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  rows.sort((a, b) => b.after - a.after);
  for (const r of rows) {
    console.log(
      `  ${String(r.side).padStart(4)}px  ${(r.before / 1048576).toFixed(2).padStart(6)} -> ` +
        `${(r.after / 1048576).toFixed(2).padStart(5)} MB  ${(r.vram / 1048576).toFixed(0).padStart(4)} MB vram  ${r.rel}`,
    );
  }
  const before = rows.reduce((s, r) => s + r.before, 0);
  const after = rows.reduce((s, r) => s + r.after, 0);
  const vram = rows.reduce((s, r) => s + r.vram, 0);
  console.log(
    `\n${rows.length} model(s): ${(before / 1048576).toFixed(1)} -> ${(after / 1048576).toFixed(1)} MB to download ` +
      `(${(100 - (after / before) * 100).toFixed(0)}% off), ${(vram / 1048576).toFixed(0)} MB of texture memory.`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
