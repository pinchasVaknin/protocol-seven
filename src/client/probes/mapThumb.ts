import * as THREE from 'three';
import { findMap, MAPS } from '../../shared/modes/ModeRegistry';
import {
  GALLERY_GROUPS,
  SHOTS_PER_GROUP,
  heroShot,
  shotsFor,
  type GalleryGroup,
  type ShotDef,
} from '../../shared/world/maps/gallery';
import { CharacterAssetService } from '../characters/CharacterAssetService';
import { ProceduralTextures } from '../engine/ProceduralTextures';
import { Renderer } from '../engine/Renderer';
import { MapModels } from '../world/MapModels';
import { MenuBackdrop } from '../world/MenuBackdrop';

/**
 * The map picture page (M17, C3): one map, drawn the way the menu draws it behind itself,
 * read back as a JPEG by `scripts/map-thumbs.mjs`.
 *
 * Play Solo shows the chosen map large and every map as a card, and the project has no map
 * pictures — no pictures of anything, M12's first paragraph — so they are made here, once,
 * by the same `MenuBackdrop` the menu stands over: the same map build, the same ambient,
 * the fight off, through its **vista** camera — on the spine lane a little before the
 * centre, looking through it, so the centre and what stands beyond it are the picture (the
 * human's note on Dunes, whose dolly runs up a side street). Committed as
 * `public/maps/<id>.jpg` and re-made when a map changes.
 *
 * `?map=<id>` picks the map. `window.__mapThumb.render()` resolves to the data URL once the
 * build has landed and a few frames have run the dolly a little way in from its end.
 *
 * ## The map's own scenery, which the menu does not draw
 *
 * `MenuBackdrop` builds the map and never loads its model files: behind a menu they would be
 * megabytes for a backdrop. A *picture* of a map needs them -- map 1 is 370 placements over
 * 38 files, and without them its picture is a green field with a wall in it. So the probe
 * loads them into the backdrop's root and waits, before any frame is run.
 *
 * ## The gallery, over the same build
 *
 * `render()` with no argument is the hero: the vista camera, the picture Play Solo's cards
 * crop. `render('flags', 2)` is one of the loading gallery's, from `shotsFor` -- the same
 * scene, a different camera, so a whole group costs one map build instead of five. The
 * camera is built here rather than reused from the backdrop because a shot is a place to
 * stand and not a move through the map, and `MenuBackdrop` only owns moves.
 */

const wanted = new URLSearchParams(window.location.search).get('map') ?? '';
let entry: ReturnType<typeof findMap>;
try {
  entry = findMap(wanted);
} catch {
  throw new Error(`map picture: no map "${wanted}". Try one of: ${MAPS.map((m) => m.id).join(', ')}`);
}
const mapId = entry.id;

/** The picture's size. The hero panel shows it at 1 536 wide on the frame; the cards crop it. */
const WIDTH = 1536;
const HEIGHT = 864;
/** Seconds into the dolly the picture is taken: a little way in from the lane's end. */
const ELAPSED_SECONDS = 6;
/** JPEG quality: the pictures are a few hundred kilobytes each at this, not a few megabytes. */
const QUALITY = 0.86;
const DT = 1 / 60;

const canvas = document.createElement('canvas');
canvas.width = WIDTH;
canvas.height = HEIGHT;
canvas.style.width = `${WIDTH}px`;
canvas.style.height = `${HEIGHT}px`;
document.body.appendChild(canvas);

const renderer = new Renderer(canvas);
renderer.setSize(WIDTH, HEIGHT, 1);
const scene = new THREE.Scene();
// The map is built at 'high' below; the renderer's tier follows once it is in the scene.
renderer.setShadowQuality('high', scene);
const textures = new ProceduralTextures(renderer.three);
const backdrop = new MenuBackdrop({
  scene,
  textures,
  shadowQuality: () => 'high',
  characterAssets: new CharacterAssetService(),
  anisotropy: () => 1,
});
// The picture is the map: no bodies, no fight.
backdrop.combat = false;
backdrop.prepare(mapId);

const models = new MapModels();
let settling: Promise<THREE.Camera> | null = null;

/** The built scene with its scenery in it, settled. Done once however many pictures follow. */
function settled(): Promise<THREE.Camera> {
  settling ??= settle();
  return settling;
}

async function settle(): Promise<THREE.Camera> {
  const deadline = performance.now() + 60_000;
  let cam = backdrop.frame(DT, WIDTH / HEIGHT);
  while (cam === null) {
    if (performance.now() > deadline) throw new Error(`map picture: "${mapId}" did not build within 60 s`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    cam = backdrop.frame(DT, WIDTH / HEIGHT);
  }
  const root = backdrop.world?.root;
  if (root !== undefined && (entry.def.models?.length ?? 0) > 0) {
    const drawn = await models.load(root, entry.def);
    if (drawn === 0) throw new Error(`map picture: "${mapId}" lists models and not one of them loaded`);
  }
  // A few frames so the particulate has drifted off its seed.
  const frames = Math.round(ELAPSED_SECONDS / DT);
  for (let i = 0; i < frames; i++) cam = backdrop.frame(DT, WIDTH / HEIGHT) ?? cam;
  return cam;
}

/** A camera stood where the shot says and aimed where it says. */
function cameraFor(shot: ShotDef): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(shot.fov, WIDTH / HEIGHT, 0.1, 2000);
  camera.position.set(shot.eye.x, shot.eye.y, shot.eye.z);
  camera.lookAt(shot.at.x, shot.at.y, shot.at.z);
  return camera;
}

function shotOf(group: GalleryGroup, index: number): ShotDef {
  const shots = shotsFor(entry.def, group);
  const shot = shots[index];
  if (shot === undefined) {
    throw new Error(`map picture: "${mapId}" has no ${group} shot ${index}; there are ${shots.length}`);
  }
  return shot;
}

async function render(group?: GalleryGroup, index?: number): Promise<string> {
  await settled();
  const shot = group === undefined || index === undefined ? heroShot(entry.def) : shotOf(group, index);
  renderer.render(scene, cameraFor(shot), null);
  return canvas.toDataURL('image/jpeg', QUALITY);
}

declare global {
  interface Window {
    __mapThumb?: {
      mapId: string;
      groups: readonly GalleryGroup[];
      perGroup: number;
      /** False for a map with no objectives: its three groups would be the same five shots. */
      wantsGallery: boolean;
      render: (group?: GalleryGroup, index?: number) => Promise<string>;
    };
  }
}

window.__mapThumb = {
  mapId,
  groups: GALLERY_GROUPS,
  perGroup: SHOTS_PER_GROUP,
  // The testbed is the Shooting Range's map and declares no objectives, so `flags` and `bomb`
  // would derive the same ring `regular` does -- ten identical files for nothing.
  wantsGallery: entry.def.objectives.length > 0,
  render,
};
