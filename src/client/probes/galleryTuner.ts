import * as THREE from 'three';
import { MAPS } from '../../shared/modes/ModeRegistry';
import {
  GALLERY_GROUPS,
  SHOTS_PER_GROUP,
  heroShot,
  shotsFor,
  type GalleryGroup,
  type ShotDef,
} from '../../shared/world/maps/gallery';
import { PICTURE_ASPECT, buildPictureScene, type PictureScene } from './pictureScene';

/**
 * The gallery tuner (2026-12-13): where the loading pictures are framed by eye.
 *
 * `gallery.ts` derives a camera for every map and group from `navBounds` and the objectives,
 * and the derivation is a starting point rather than an answer: map 1 is 120 m across with
 * 20 m towers and foundry is 62 m behind a perimeter wall, and one set of numbers cannot
 * flatter both. This is where the ones that need a human get one.
 *
 * ## The view is the picture
 *
 * The scene comes from `pictureScene`, which is the same module `mapThumb.ts` renders the
 * committed JPEGs through, at the same aspect, with the map's model files loaded. A tuner
 * framed in a slightly different scene is worse than no tuner, because its numbers look
 * right. The canvas is letterboxed into the pane rather than filling it, for the same reason.
 *
 * ## It prints, it does not write
 *
 * The record goes in `AUTHORED_SHOTS` by hand. That is the whole mechanism that keeps a tuned
 * shot safe from the next generation -- there is no run that writes `gallery.ts`, so there is
 * no run that can overwrite one.
 */

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Metres a second the free camera flies, and the multiplier shift gives it. */
const FLY_SPEED = 18;

const FLY_FAST = 4;

/** Radians of yaw and pitch a pixel of mouse drag is worth. */
const LOOK_PER_PIXEL = 0.0032;

/** How far in front of the eye the printed `at` is put. A record is a point, not a direction. */
const AIM_DISTANCE = 30;

/** Pitch is clamped short of straight up and straight down, where yaw stops meaning anything. */
const MAX_PITCH = Math.PI / 2 - 0.02;

const STORE_KEY = 'protocolSeven.galleryTuner.v1';
//#endregion

// ========================================== TYPES ============================================= \\
//#region Types
interface Pose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  fov: number;
}

interface Picked {
  mapId: string;
  group: GalleryGroup | 'hero';
  index: number;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function need<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`gallery tuner: no ${what}`);
  return value;
}

/** A shot read back as a pose: the eye, and the direction from it to the aim. */
function poseOf(shot: ShotDef): Pose {
  const dx = shot.at.x - shot.eye.x;
  const dy = shot.at.y - shot.eye.y;
  const dz = shot.at.z - shot.eye.z;
  return {
    x: shot.eye.x,
    y: shot.eye.y,
    z: shot.eye.z,
    yaw: Math.atan2(-dx, -dz),
    pitch: Math.atan2(dy, Math.hypot(dx, dz)),
    fov: shot.fov,
  };
}

/** And back: the aim is a point `AIM_DISTANCE` down the look, rounded to the centimetre. */
function shotOf(pose: Pose): ShotDef {
  const cosPitch = Math.cos(pose.pitch);
  const dir = new THREE.Vector3(-Math.sin(pose.yaw) * cosPitch, Math.sin(pose.pitch), -Math.cos(pose.yaw) * cosPitch);
  const round = (n: number): number => Math.round(n * 100) / 100;
  return {
    eye: { x: round(pose.x), y: round(pose.y), z: round(pose.z) },
    at: {
      x: round(pose.x + dir.x * AIM_DISTANCE),
      y: round(pose.y + dir.y * AIM_DISTANCE),
      z: round(pose.z + dir.z * AIM_DISTANCE),
    },
    fov: Math.round(pose.fov),
  };
}

function record(picked: Picked, shot: ShotDef): string {
  const vec = (v: { x: number; y: number; z: number }): string => `{ x: ${v.x}, y: ${v.y}, z: ${v.z} }`;
  const body = `{ eye: ${vec(shot.eye)}, at: ${vec(shot.at)}, fov: ${shot.fov} }`;
  if (picked.group === 'hero') {
    return `// in AUTHORED_HERO, in src/shared/world/maps/gallery.ts\n'${picked.mapId}': ${body},`;
  }
  const slots = Array.from({ length: SHOTS_PER_GROUP }, (_, i) => (i === picked.index ? body : 'null'));
  return [
    '// in AUTHORED_SHOTS, in src/shared/world/maps/gallery.ts',
    `'${picked.mapId}': {`,
    `  ${picked.group}: [`,
    ...slots.map((s) => `    ${s},`),
    '  ],',
    '},',
    '',
    `// then: node scripts/map-thumbs.mjs ${picked.mapId} ${picked.group} ${picked.index}`,
  ].join('\n');
}
//#endregion

// ========================================= THE PAGE =========================================== \\
//#region The Page
const viewHost = need(document.getElementById('view'), 'view');
const panel = need(document.getElementById('panel'), 'panel');
const hint = need(document.getElementById('hint'), 'hint');
const busy = need(document.getElementById('busy'), 'busy');

const canvas = document.createElement('canvas');
viewHost.insertBefore(canvas, hint);

const held = new Set<string>();
let picture: PictureScene | null = null;
let pose: Pose = { x: 0, y: 20, z: 40, yaw: 0, pitch: -0.3, fov: 62 };
let picked: Picked = readPicked();
let out: HTMLTextAreaElement | null = null;

function readPicked(): Picked {
  const first = MAPS[0]?.id ?? 'mp_foundry';
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (raw === null) return { mapId: first, group: 'regular', index: 0 };
    return JSON.parse(raw) as Picked;
  } catch {
    return { mapId: first, group: 'regular', index: 0 };
  }
}

function remember(): void {
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(picked));
  } catch {
    // A tuner that cannot remember the last map is a tuner that still works.
  }
}

/** The shot the pick currently stands for: the authored one if there is one, else derived. */
function pickedShot(): ShotDef {
  if (picture === null) return { eye: { x: 0, y: 20, z: 40 }, at: { x: 0, y: 0, z: 0 }, fov: 62 };
  if (picked.group === 'hero') return heroShot(picture.def);
  const shots = shotsFor(picture.def, picked.group);
  return shots[picked.index] ?? shots[0] ?? heroShot(picture.def);
}

async function openMap(mapId: string): Promise<void> {
  picture?.dispose();
  picture = null;
  busy.hidden = false;
  busy.textContent = 'BUILDING THE MAP';
  const next = buildPictureScene(canvas, mapId);
  picture = next;
  resize();
  await next.settled();
  if (picture !== next) return;
  busy.hidden = true;
  pose = poseOf(pickedShot());
  draw();
}

function resize(): void {
  const pad = 24;
  const w = Math.max(320, viewHost.clientWidth - pad);
  const h = Math.max(180, viewHost.clientHeight - pad);
  // Letterboxed to the picture's aspect: the pane is not the frame, the JPEG is.
  const width = Math.min(w, h * PICTURE_ASPECT);
  canvas.style.width = `${Math.round(width)}px`;
  canvas.style.height = `${Math.round(width / PICTURE_ASPECT)}px`;
  picture?.renderer.setSize(Math.round(width), Math.round(width / PICTURE_ASPECT), window.devicePixelRatio);
}

function draw(): void {
  if (picture === null) return;
  picture.renderer.render(picture.scene, picture.cameraFor(shotOf(pose)), null);
  if (out !== null) out.value = record(picked, shotOf(pose));
  hint.textContent = `WASD fly · Q/E down,up · shift fast · drag to look · eye ${pose.x.toFixed(1)}, ${pose.y.toFixed(1)}, ${pose.z.toFixed(1)} · fov ${Math.round(pose.fov)}`;
}

function fly(dt: number): void {
  if (picture === null || held.size === 0) return;
  const speed = FLY_SPEED * dt * (held.has('shiftleft') || held.has('shiftright') ? FLY_FAST : 1);
  const cosPitch = Math.cos(pose.pitch);
  const fx = -Math.sin(pose.yaw) * cosPitch;
  const fz = -Math.cos(pose.yaw) * cosPitch;
  const fy = Math.sin(pose.pitch);
  const rx = Math.cos(pose.yaw);
  const rz = -Math.sin(pose.yaw);
  let moved = false;
  const step = (x: number, y: number, z: number): void => {
    pose.x += x * speed;
    pose.y += y * speed;
    pose.z += z * speed;
    moved = true;
  };
  if (held.has('keyw')) step(fx, fy, fz);
  if (held.has('keys')) step(-fx, -fy, -fz);
  if (held.has('keyd')) step(rx, 0, rz);
  if (held.has('keya')) step(-rx, 0, -rz);
  if (held.has('keye')) step(0, 1, 0);
  if (held.has('keyq')) step(0, -1, 0);
  if (moved) draw();
}

let last = performance.now();
function loop(): void {
  const now = performance.now();
  fly(Math.min(0.05, (now - last) / 1000));
  last = now;
  window.requestAnimationFrame(loop);
}

function buildPanel(): void {
  panel.replaceChildren();
  const h1 = document.createElement('h1');
  h1.textContent = 'GALLERY TUNER';
  panel.appendChild(h1);

  const bar = document.createElement('div');
  bar.className = 'bar';
  const maps = document.createElement('select');
  for (const m of MAPS) {
    const option = document.createElement('option');
    option.value = m.id;
    option.textContent = m.id;
    maps.appendChild(option);
  }
  maps.value = picked.mapId;
  maps.addEventListener('change', () => {
    picked = { ...picked, mapId: maps.value };
    remember();
    void openMap(maps.value);
  });
  bar.appendChild(maps);

  const groups = document.createElement('select');
  for (const g of ['hero', ...GALLERY_GROUPS]) {
    const option = document.createElement('option');
    option.value = g;
    option.textContent = g;
    groups.appendChild(option);
  }
  groups.value = picked.group;
  const indices = document.createElement('select');
  for (let i = 0; i < SHOTS_PER_GROUP; i++) {
    const option = document.createElement('option');
    option.value = String(i);
    option.textContent = `shot ${i}`;
    indices.appendChild(option);
  }
  indices.value = String(picked.index);
  const repick = (): void => {
    picked = { ...picked, group: groups.value as Picked['group'], index: Number(indices.value) };
    indices.disabled = picked.group === 'hero';
    remember();
    pose = poseOf(pickedShot());
    draw();
  };
  groups.addEventListener('change', repick);
  indices.addEventListener('change', repick);
  indices.disabled = picked.group === 'hero';
  bar.appendChild(groups);
  bar.appendChild(indices);

  const reset = document.createElement('button');
  reset.textContent = 'back to derived';
  reset.addEventListener('click', () => {
    pose = poseOf(pickedShot());
    draw();
  });
  bar.appendChild(reset);
  panel.appendChild(bar);

  const fovHead = document.createElement('h2');
  fovHead.textContent = 'FIELD OF VIEW';
  panel.appendChild(fovHead);
  const row = document.createElement('div');
  row.className = 'row';
  const label = document.createElement('span');
  label.textContent = 'fov';
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '30';
  slider.max = '95';
  slider.step = '1';
  slider.value = String(pose.fov);
  const number = document.createElement('input');
  number.type = 'number';
  number.value = String(Math.round(pose.fov));
  const setFov = (v: number): void => {
    pose.fov = v;
    slider.value = String(v);
    number.value = String(v);
    draw();
  };
  slider.addEventListener('input', () => setFov(Number(slider.value)));
  number.addEventListener('change', () => setFov(Number(number.value)));
  row.append(label, slider, number);
  panel.appendChild(row);

  const outHead = document.createElement('h2');
  outHead.textContent = 'THE RECORD';
  panel.appendChild(outHead);
  const area = document.createElement('textarea');
  area.readOnly = true;
  out = area;
  panel.appendChild(area);

  const copyBar = document.createElement('div');
  copyBar.className = 'bar';
  const copy = document.createElement('button');
  copy.textContent = 'copy';
  copy.addEventListener('click', () => {
    void navigator.clipboard.writeText(area.value).then(
      () => {
        copy.textContent = 'copied';
        window.setTimeout(() => {
          copy.textContent = 'copy';
        }, 1200);
      },
      () => {
        copy.textContent = 'select it by hand';
      },
    );
  });
  copyBar.appendChild(copy);
  panel.appendChild(copyBar);

  const note = document.createElement('p');
  note.className = 'small';
  note.textContent =
    'Paste into gallery.ts, then re-shoot that one picture with the command printed above. ' +
    'Generation never writes gallery.ts, so a record tuned here is not overwritten by it.';
  panel.appendChild(note);
}

let dragging = false;
canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointerup', (e) => {
  dragging = false;
  canvas.releasePointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  pose.yaw -= e.movementX * LOOK_PER_PIXEL;
  pose.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, pose.pitch - e.movementY * LOOK_PER_PIXEL));
  draw();
});
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  held.add(e.code.toLowerCase());
});
window.addEventListener('keyup', (e) => held.delete(e.code.toLowerCase()));
window.addEventListener('blur', () => held.clear());
window.addEventListener('resize', () => {
  resize();
  draw();
});

buildPanel();
resize();
loop();
void openMap(picked.mapId);
//#endregion
