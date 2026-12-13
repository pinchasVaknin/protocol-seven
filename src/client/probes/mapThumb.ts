import { findMap, MAPS } from '../../shared/modes/ModeRegistry';
import {
  GALLERY_GROUPS,
  SHOTS_PER_GROUP,
  heroShot,
  shotsFor,
  type GalleryGroup,
  type ShotDef,
} from '../../shared/world/maps/gallery';
import { PICTURE_HEIGHT, PICTURE_WIDTH, buildPictureScene } from './pictureScene';

/**
 * The map picture page (M17, C3): one map, drawn the way the menu draws it behind itself,
 * read back as a JPEG by `scripts/map-thumbs.mjs`.
 *
 * Play Solo shows the chosen map large and every map as a card, and the loading gallery shows
 * five pictures a mode group while a match fetches its model files. All of them are made here,
 * over one build of the map -- the build is the slow part and a camera is not -- through
 * `pictureScene`, which `galleryTuner.ts` frames them in so the tuner cannot drift from this.
 *
 * `?map=<id>` picks the map. `window.__mapThumb.render()` is the hero, the picture the cards
 * crop; `render('flags', 2)` is one of the gallery's.
 */

const wanted = new URLSearchParams(window.location.search).get('map') ?? '';
let entry: ReturnType<typeof findMap>;
try {
  entry = findMap(wanted);
} catch {
  throw new Error(`map picture: no map "${wanted}". Try one of: ${MAPS.map((m) => m.id).join(', ')}`);
}
const mapId = entry.id;

/** JPEG quality: the pictures are a few hundred kilobytes each at this, not a few megabytes. */
const QUALITY = 0.86;

const canvas = document.createElement('canvas');
canvas.width = PICTURE_WIDTH;
canvas.height = PICTURE_HEIGHT;
canvas.style.width = `${PICTURE_WIDTH}px`;
canvas.style.height = `${PICTURE_HEIGHT}px`;
document.body.appendChild(canvas);

const picture = buildPictureScene(canvas, mapId);
picture.renderer.setSize(PICTURE_WIDTH, PICTURE_HEIGHT, 1);

function shotOf(group: GalleryGroup, index: number): ShotDef {
  const shots = shotsFor(entry.def, group);
  const shot = shots[index];
  if (shot === undefined) {
    throw new Error(`map picture: "${mapId}" has no ${group} shot ${index}; there are ${shots.length}`);
  }
  return shot;
}

async function render(group?: GalleryGroup, index?: number): Promise<string> {
  await picture.settled();
  const shot = group === undefined || index === undefined ? heroShot(entry.def) : shotOf(group, index);
  picture.renderer.render(picture.scene, picture.cameraFor(shot), null);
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
