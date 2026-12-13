#!/usr/bin/env node
/**
 * The map pictures (M17, C3).
 *
 * Renders every registered map through `probes/map-thumb.html` — the menu's own backdrop,
 * built and lit as the menu builds and lights it, the fight off — in the headless Chrome
 * `layout-probe.mjs` already drives, and writes the JPEGs to `public/maps/<id>.jpg`. Play
 * Solo shows the chosen one large and every one as a card (both crop the same file), and the
 * project has no other picture of a map. Committed like any other asset; re-made when a map
 * is added or changed.
 *
 * Software WebGL (`--disable-gpu`, SwiftShader) on purpose, as `skin-thumbs.mjs`, so a
 * machine without a GPU renders these at all and two machines render them much alike. Not
 * identically: see the note above the loop. A map is a few seconds each.
 *
 * ## The loading gallery, over the same build
 *
 * Besides the hero, every map gets `public/maps/<id>/<group>/NN.jpg` — the pictures shown
 * while a match fetches its model files, which on map 1 is five measured seconds. The three
 * groups and the cameras are `src/shared/world/maps/gallery.ts`; this script only asks for
 * them. One page load builds a map once and takes all sixteen of its pictures, because the
 * build is the slow part and the camera is not.
 *
 * `node scripts/map-thumbs.mjs` — every picture of every map.
 * `node scripts/map-thumbs.mjs mp_map1` — every picture of one map.
 * `node scripts/map-thumbs.mjs mp_map1 flags 3` — re-shoot one, after tuning its record.
 *
 * Nothing here ever writes `gallery.ts`, which is what makes a hand-tuned shot safe: the
 * next run reads the tuned record and renders it, with no merge to get wrong.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, withPage } from './headless-chrome.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'public/maps');

/** The map ids, read off the map files the way `check-*` scripts read their tables. */
function registered() {
  const dir = path.join(ROOT, 'src/shared/world/maps');
  const out = [];
  for (const file of ['foundry.ts', 'dunes.ts', 'depot.ts', 'studio/map1.ts', 'greybox.ts']) {
    const source = readFileSync(path.join(dir, file), 'utf8');
    const m = /^\s*id: '([a-z_0-9]+)',/m.exec(source) ?? /id: '([a-z_0-9]+)' }\)/.exec(source);
    if (m !== null) out.push(m[1]);
  }
  return out;
}

const all = registered();
const argv = process.argv.slice(2);

/** `mp_map1 flags 3` is one picture; anything else is a list of maps, or all of them. */
const single =
  argv.length === 3 && /^[a-z]+$/.test(argv[1]) && /^\d+$/.test(argv[2])
    ? { id: argv[0], group: argv[1], index: Number(argv[2]) }
    : null;
const ids = single !== null ? [single.id] : argv.length > 0 ? argv : all;
for (const id of ids) {
  if (!all.includes(id)) {
    console.error(`no map "${id}". Known: ${all.join(', ')}`);
    process.exit(1);
  }
}

mkdirSync(OUT_DIR, { recursive: true });

/** Ask the page for one picture and write it. Answers the bytes written. */
async function shoot(cdp, sessionId, id, call, file) {
  const started = Date.now();
  const dataUrl = await evaluate(cdp, sessionId, call);
  const match = /^data:image\/jpeg;base64,(.+)$/.exec(dataUrl);
  if (match === null) throw new Error(`"${id}" did not come back as a JPEG data URL (${call})`);
  const bytes = Buffer.from(match[1], 'base64');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  const shown = path.relative(ROOT, file).replace(/\\/g, '/');
  console.log(`${shown.padEnd(44)} ${String(Math.round(bytes.length / 1024)).padStart(4)} kB  (${Date.now() - started} ms)`);
  return bytes.length;
}

let written = 0;
let total = 0;

/**
 * One browser per map, not one page for all of them.
 *
 * For isolation, and nothing stronger. The honest state of the claim this file's header used
 * to make: **the pictures are not bit-reproducible on map 1.** Two full runs leave eleven to
 * fifteen of its JPEGs changed, and none of the four maps without model files move at all.
 * A fresh page a map was tried for it and did not fix it, and neither did adding the model
 * files to the scene in the map's declared order rather than as they arrive — so the cause is
 * under SwiftShader, not in this code. A fresh page is kept because isolation is worth having
 * on its own; the determinism is not there to rely on.
 *
 * What follows from that: run this when a map or a shot record has actually changed. Run it
 * routinely and map 1's thirteen megabytes are a diff for nothing.
 */
for (const id of ids) {
  await withPage('maps', `/probes/map-thumb.html?map=${id}`, async ({ cdp, sessionId }) => {
    const ready = await evaluate(cdp, sessionId, 'window.__mapThumb !== undefined');
    if (ready !== true) throw new Error(`the picture page loaded but never installed window.__mapThumb for "${id}"`);

    if (single !== null) {
      const file = path.join(OUT_DIR, id, single.group, `${String(single.index).padStart(2, '0')}.jpg`);
      total += await shoot(cdp, sessionId, id, `window.__mapThumb.render('${single.group}', ${single.index})`, file);
      written += 1;
      return;
    }

    // The hero: the picture Play Solo shows large and crops into cards.
    total += await shoot(cdp, sessionId, id, 'window.__mapThumb.render()', path.join(OUT_DIR, `${id}.jpg`));
    written += 1;

    if ((await evaluate(cdp, sessionId, 'window.__mapThumb.wantsGallery')) !== true) {
      console.log(`${id.padEnd(44)}      (no objectives: hero only)`);
      return;
    }

    const groups = await evaluate(cdp, sessionId, 'window.__mapThumb.groups');
    const perGroup = await evaluate(cdp, sessionId, 'window.__mapThumb.perGroup');
    for (const group of groups) {
      for (let i = 0; i < perGroup; i++) {
        const file = path.join(OUT_DIR, id, group, `${String(i).padStart(2, '0')}.jpg`);
        total += await shoot(cdp, sessionId, id, `window.__mapThumb.render('${group}', ${i})`, file);
        written += 1;
      }
    }
  });
}

console.log(`\n${written} picture(s), ${(total / 1048576).toFixed(1)} MB, written to public/maps/.`);
