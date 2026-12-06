#!/usr/bin/env node
/**
 * The sixteen procedural materials, as files, for the map studio.
 *
 * The studio (a separate project) draws a brush as a flat swatch of the material's base
 * colour. That was honest while the materials were colour and noise, and stopped being honest
 * the day they were cut with relief: a path laid as one box with `clayTile` and a `uvScale`
 * already reads as paving in the game, and the studio is the only place it does not.
 *
 * Rather than port the sixteen painters into the studio — two copies, drifting, with the drift
 * invisible until a map looks right in the editor and wrong in the game — the painters stay in
 * `ProceduralTextures.ts` and their output is exported. The studio then shows the game's own
 * pixels, and `materials.json` carries the four numbers it would otherwise copy by hand: how
 * far a tile stretches, how deep it is cut, its base colour, and what it costs a bullet.
 *
 * Nothing is written into `public/`, and that is deliberate. A procedural material's whole
 * point is that it costs no download, so these PNGs must never become shipped assets: the
 * output directory is a required argument, named by whoever wants the files.
 *
 * Software WebGL (`--disable-gpu`, SwiftShader) through the same `headless-chrome.mjs` that
 * `map-thumbs.mjs` and `skin-thumbs.mjs` already run on. The painters are seeded per material
 * and never touch the GPU, so the bytes are the same on every machine either way; the renderer
 * exists only because `ProceduralTextures` asks one for its anisotropy.
 *
 * `node scripts/export-material-tiles.mjs <out-dir>` — re-run whenever a painter or a bump
 * value changes.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { evaluate, withPage } from './headless-chrome.mjs';

const PAGE = '/probes/material-tiles.html';

const asked = process.argv.slice(2);
if (asked.length !== 1) {
  console.error('usage: node scripts/export-material-tiles.mjs <out-dir>');
  console.error('  e.g. node scripts/export-material-tiles.mjs ../../Map_Builder/public/materials');
  console.error('  The directory is required: these files are for another project and must not');
  console.error('  land in public/, where they would become a download the game does not need.');
  process.exit(1);
}
const OUT_DIR = path.resolve(asked[0]);

/** A PNG data URL as bytes, or a clear failure naming what came back instead. */
function pngBytes(dataUrl, what) {
  const match = /^data:image\/png;base64,(.+)$/.exec(String(dataUrl));
  if (match === null) throw new Error(`${what} did not come back as a PNG data URL`);
  return Buffer.from(match[1], 'base64');
}

mkdirSync(OUT_DIR, { recursive: true });

const rows = await withPage('materials', PAGE, async ({ cdp, sessionId }) => {
  const keys = await evaluate(cdp, sessionId, 'window.__materialTiles?.keys ?? null');
  if (keys === null) {
    throw new Error('the material tiles page loaded but never installed window.__materialTiles');
  }

  const written = [];
  for (const key of keys) {
    const tile = await evaluate(cdp, sessionId, `window.__materialTiles.tile(${JSON.stringify(key)})`);
    const colourFile = `${key}.png`;
    const colour = pngBytes(tile.colour, `${key}'s colour tile`);
    writeFileSync(path.join(OUT_DIR, colourFile), colour);

    let normalFile = null;
    let normalBytes = 0;
    if (tile.normal !== null) {
      normalFile = `${key}_n.png`;
      const bytes = pngBytes(tile.normal, `${key}'s normal tile`);
      writeFileSync(path.join(OUT_DIR, normalFile), bytes);
      normalBytes = bytes.length;
    }

    written.push({
      key,
      worldScale: tile.worldScale,
      bump: tile.bump,
      baseColor: `#${tile.baseColor.toString(16).padStart(6, '0')}`,
      penetrationDensity: tile.penetrationDensity,
      colour: colourFile,
      normal: normalFile,
    });
    console.log(
      `${key.padEnd(13)} ${String(Math.round(colour.length / 1024)).padStart(3)} kB` +
        (normalFile === null
          ? '  —  no relief: this surface is paint'
          : ` + ${String(Math.round(normalBytes / 1024)).padStart(3)} kB relief (bump ${tile.bump})`),
    );
  }
  return written;
});

writeFileSync(
  path.join(OUT_DIR, 'materials.json'),
  `${JSON.stringify(
    {
      note: 'Written by scripts/export-material-tiles.mjs in PROTOCOL SEVEN. Do not edit by hand.',
      tileSize: 256,
      // Null is a statement, not a gap: hazard chevrons and the accent stripe are paint on a
      // flat surface, and lighting them as relief would be a lie the game does not tell.
      materials: rows,
    },
    null,
    2,
  )}\n`,
);

const withRelief = rows.filter((r) => r.normal !== null).length;
console.log(
  `\n${rows.length} material(s) written to ${OUT_DIR} — ` +
    `${withRelief} with a relief map, ${rows.length - withRelief} painted flat, and materials.json beside them.`,
);
