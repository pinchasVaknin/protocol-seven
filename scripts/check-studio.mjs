#!/usr/bin/env node
/**
 * The studio asset audit (2026-12-15).
 *
 * `public/models/studio` was the one model folder with no gate. `check-weapons` holds the
 * weapons, `check-props` the crates and the turret, `check-skins` the bots -- and the 38 files
 * that are most of what a player downloads and nearly all of what the GPU holds were audited
 * by nothing. They arrived at 92.7 MB and 1,618 MB of texture memory and stayed there for a
 * week, through three sessions of looking for the lag somewhere else.
 *
 * The reason the hole existed is that these files are not *built* from a recipe the way a
 * weapon is: `import-map1.mjs` copies them out of the map studio, so the pipeline had no step
 * that could have had an opinion. `studio-build.mjs` is now that step, and this is the gate
 * that makes forgetting it fail the build instead of the frame.
 *
 * ## What is audited
 *
 *   1. **The map and the folder agree.** Every model `map1.data.ts` places has its file, and
 *      every `.glb` in the folder is placed by the map. The importer already sweeps, so a file
 *      here that nothing places means the sweep was skipped and a player is downloading it.
 *   2. **Textures within the tier.** 1024 on a building, 512 on everything else, from
 *      `studio-build.mjs`'s own table so the two can never drift. A file straight out of the
 *      studio trips this on its first image.
 *   3. **Textures are WebP.** The studio exports PNG and JPEG; WebP means the pass ran.
 *   4. **Download and texture memory, in total.** The per-file limits above cannot catch a map
 *      that simply places more: these two can. Texture memory is the number that decides
 *      whether the map runs, so it is the one with the tightest headroom.
 *   5. **Triangles, in total.** `studio-build.mjs` promises it does not touch geometry. This is
 *      that promise, as a number: a pass that welds, decimates or re-exports a mesh moves it.
 *
 * Nothing here decodes a pixel or a vertex; the JSON chunk and the image headers are enough.
 * Exit code 1 on any violation.
 */
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { glbImages, readGlb } from './glb-images.mjs';
import { placedModels, sideFor } from './studio-build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = 'public/models/studio';
const BUILD = 'node scripts/studio-build.mjs';

/**
 * The totals.
 *
 * Each is a ceiling a *deliberate* change should fit under and an accident should not. The
 * accident worth catching is a re-import with no build behind it, which puts the folder back at
 * 92.7 MB and 1,618 MB and would trip both of these several times over. The headroom is for a
 * map that grows: a few more models, not a second Crownstone.
 *
 * `MAX_VRAM_MB` is the one that matters. Download is paid once and the browser caches it;
 * texture memory is paid by every frame, on every machine, and 1.6 GB of it is what made a map
 * that renders 142k triangles unplayable.
 */
const MAX_BYTES = 36 * 1024 * 1024;
const MAX_VRAM_MB = 640;
/** Geometry is not this pass's business; the number is here so that staying true is checkable. */
const EXPECTED_TRIS = 142_692;
const TRI_TOLERANCE = 0;
const FORMATS = new Set(['image/webp']);

function triangles(json) {
  let n = 0;
  for (const mesh of json.meshes ?? []) {
    for (const prim of mesh.primitives) {
      const accessor = prim.indices !== undefined ? json.accessors[prim.indices] : json.accessors[prim.attributes.POSITION];
      if ((prim.mode ?? 4) === 4) n += accessor.count / 3;
    }
  }
  return Math.round(n);
}

/** What the GPU holds for a file: every image at RGBA, plus a third again for its mip chain. */
function vramBytes(images) {
  let bytes = 0;
  for (const im of images) bytes += im.width * im.height * 4 * 1.333;
  return bytes;
}

function filesUnder(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(p));
    else if (entry.name.endsWith('.glb')) out.push(p);
  }
  return out;
}

const problems = [];
const placed = placedModels();
const root = path.join(ROOT, DIR);
const onDisk = filesUnder(root)
  .map((p) => path.relative(root, p).split(path.sep).join('/'))
  .sort();

// ---- 1. the map and the folder agree ------------------------------------------------
for (const rel of placed) {
  if (!onDisk.includes(rel)) problems.push(`${DIR}/${rel} is placed by map 1 and is not on disk — run \`node scripts/import-map1.mjs\`, then \`${BUILD}\`.`);
}
for (const rel of onDisk) {
  if (!placed.includes(rel)) problems.push(`${DIR}/${rel} is on disk and placed by nothing; the importer sweeps this folder, so it was not run.`);
}

let totalBytes = 0;
let totalVram = 0;
let totalTris = 0;
for (const rel of onDisk) {
  const glb = readGlb(path.join(root, rel));
  const images = glbImages(glb);
  const label = `${DIR}/${rel}`;
  const side = sideFor(rel);
  totalBytes += glb.bytes;
  totalVram += vramBytes(images);
  totalTris += triangles(glb.json);

  for (const im of images) {
    // ---- 2. textures within the tier --------------------------------------------------
    if (im.width > side || im.height > side) {
      problems.push(`${label} image ${im.index} is ${im.width}x${im.height}; the limit at this path is ${side} on a side — run \`${BUILD}\`.`);
    }
    // ---- 3. textures are WebP ---------------------------------------------------------
    if (!FORMATS.has(im.mimeType)) {
      problems.push(`${label} image ${im.index} is ${im.mimeType}; WebP only — run \`${BUILD}\`.`);
    }
  }
}

// ---- 4. download and texture memory, in total ---------------------------------------
if (totalBytes > MAX_BYTES) {
  problems.push(`${DIR} is ${(totalBytes / 1048576).toFixed(1)} MB; the limit is ${(MAX_BYTES / 1048576).toFixed(0)} MB — run \`${BUILD}\`.`);
}
const vramMb = totalVram / 1048576;
if (vramMb > MAX_VRAM_MB) {
  problems.push(`${DIR} costs ${vramMb.toFixed(0)} MB of texture memory; the limit is ${MAX_VRAM_MB} MB — run \`${BUILD}\`.`);
}

// ---- 5. triangles, in total ----------------------------------------------------------
if (onDisk.length > 0 && Math.abs(totalTris - EXPECTED_TRIS) > TRI_TOLERANCE) {
  problems.push(
    `${DIR} holds ${totalTris.toLocaleString('en-US')} triangles where it held ${EXPECTED_TRIS.toLocaleString('en-US')}. ` +
      'The texture pass does not touch geometry, so either a model changed in the studio — update EXPECTED_TRIS ' +
      'in scripts/check-studio.mjs with the new figure — or something in the pipeline re-welded a mesh.',
  );
}

if (problems.length > 0) {
  console.error('studio audit FAILED:\n');
  for (const p of problems) console.error(`  ${p}\n`);
  console.error(`${problems.length} problem(s). See scripts/check-studio.mjs.`);
  process.exit(1);
}

console.log(
  `studio audit ok — ${onDisk.length} model(s) in ${DIR}, ${(totalBytes / 1048576).toFixed(1)} MB to download and ` +
    `${vramMb.toFixed(0)} MB of texture memory (limits ${(MAX_BYTES / 1048576).toFixed(0)} and ${MAX_VRAM_MB}); ` +
    `every texture WebP and within its tier, ${totalTris.toLocaleString('en-US')} triangles untouched.`,
);
