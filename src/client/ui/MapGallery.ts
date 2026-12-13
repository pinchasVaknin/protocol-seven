/**
 * The map's own pictures, shown while it loads (fix plan §2.4).
 *
 * One picture up out of the black, held, back down to black, then the next. The pictures are
 * the ones `scripts/map-thumbs.mjs` shot of this map through the game's own renderer, from
 * the group the mode is played over -- Domination's flags, Search & Destroy's sites, the wide
 * views for everything else. A player waiting for map 1 is looking at map 1.
 *
 * ## It cannot lie, and it cannot be a timer
 *
 * The bar under the pictures is the real readiness: the map's build chunks and the bytes of
 * its model files, both counted. `LoadingScreen` already states the rule this inherits -- a
 * progress bar driven by a `setInterval` is worse than no bar, because it keeps moving when
 * the thing it describes has stopped. The slideshow is driven by the render pass's own `dt`
 * for the same reason: it stops when the frame loop stops, instead of running on in a
 * background tab over a build that is not happening.
 *
 * ## The minimum, and why it is not padding
 *
 * `shown` counts pictures that have been seen whole. The launch holds for at least
 * `MINIMUM_PICTURES` of them even when there is nothing left to wait for, because this is
 * also where the map and the mode are announced: over the network the map is chosen by a
 * vote this player may have lost, and cutting from the ballot to the spawn with no look at
 * where they are is the complaint the gallery exists to answer. Two pictures is the least
 * that reads as a look rather than a flash.
 *
 * ## A map with no gallery
 *
 * The generator shoots groups only for maps that have objectives to point a camera at, so
 * the Shooting Range has one picture, its hero. The rotation falls back to it rather than
 * asking for files that were never written.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { el } from './Dom';
import type { GameModeId } from '../../shared/modes/GameMode';
import { findMap } from '../../shared/modes/ModeRegistry';
import {
  groupForMode,
  hasGallery,
  heroPath,
  picturePath,
  SHOTS_PER_GROUP,
} from '../../shared/world/maps/gallery';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Up out of the black, seconds. */
const FADE_IN_SECONDS = 0.35;

/** Held at full, seconds. The next picture is fetched during this. */
const HOLD_SECONDS = 0.7;

/** Back down to black, seconds. */
const FADE_OUT_SECONDS = 0.35;

/** One picture, end to end. */
const PICTURE_SECONDS = FADE_IN_SECONDS + HOLD_SECONDS + FADE_OUT_SECONDS;

/** Whole pictures the launch waits for even with nothing left to load. See the file comment. */
export const MINIMUM_PICTURES = 2;
//#endregion

// ====================================== CLASS MapGallery ====================================== \\
//#region Class MapGallery
export class MapGallery {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly root: HTMLElement;
  private readonly picture: HTMLImageElement;
  private readonly caption: HTMLElement;
  private readonly fill: HTMLElement;

  /** The pictures in rotation, in order. At least one: a map always has its hero. */
  private paths: readonly string[] = [];
  private index = 0;
  private elapsed = 0;
  private seen = 0;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(host: HTMLElement) {
    this.root = el('div', 'op-gallery');
    this.root.hidden = true;

    this.picture = document.createElement('img');
    this.picture.className = 'op-gallery__shot';
    // Decorative: the caption below says where this is, and a screen reader does not need the
    // same sentence twice.
    this.picture.alt = '';

    this.caption = el('p', 'op-gallery__caption');

    const track = el('div', 'op-gallery__track');
    this.fill = el('div', 'op-gallery__fill');
    track.appendChild(this.fill);

    this.root.append(this.picture, this.caption, track);
    host.appendChild(this.root);
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  get visible(): boolean {
    return !this.root.hidden;
  }

  /** Whole pictures seen since `show`. What the launch's minimum is counted in. */
  get shown(): number {
    return this.seen;
  }

  /** Put the gallery up for a map about to be loaded, in the mode it will be played in. */
  show(mapId: string, modeId: GameModeId): void {
    this.paths = pathsFor(mapId, modeId);
    this.index = 0;
    this.elapsed = 0;
    this.seen = 0;
    this.caption.textContent = nameOf(mapId);
    this.fill.style.width = '0%';
    this.picture.src = this.paths[0] ?? '';
    this.picture.style.opacity = '0';
    this.root.hidden = false;
  }

  /**
   * One frame: advance the rotation and show how far the loading has got.
   *
   * `dt` is the render pass's, not a clock of this screen's own. `ratio` is the real
   * readiness, clamped: a caller that counts past its own total cannot overfill the bar.
   */
  update(dt: number, ratio: number): void {
    if (this.root.hidden) return;

    this.elapsed += Math.max(0, dt);
    if (this.elapsed >= PICTURE_SECONDS && this.paths.length > 0) {
      // One picture a frame, however long the frame was. `Game.draw` does not clamp its `dt`
      // from above, so a tab that was hidden for a minute comes back with a minute of it; a
      // loop here would count sixty pictures no monitor ever displayed, and `shown` is the
      // number the launch's minimum is read from. The overshoot is dropped with it.
      this.elapsed = 0;
      this.seen += 1;
      this.index = (this.index + 1) % this.paths.length;
      this.picture.src = this.paths[this.index] ?? '';
    }
    this.picture.style.opacity = String(opacityAt(this.elapsed));
    this.fill.style.width = `${Math.round(clamp01(ratio) * 100)}%`;
  }

  hide(): void {
    this.root.hidden = true;
    // Let go of the bytes: a picture nobody is looking at is a decoded bitmap nobody needs.
    this.picture.removeAttribute('src');
  }

  dispose(): void {
    this.root.remove();
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/** The rotation for this map in this mode, or the hero alone for a map with no gallery. */
function pathsFor(mapId: string, modeId: GameModeId): readonly string[] {
  const def = defOf(mapId);
  if (def === null || !hasGallery(def)) return [heroPath(mapId)];
  const group = groupForMode(modeId);
  const out: string[] = [];
  for (let i = 0; i < SHOTS_PER_GROUP; i++) out.push(picturePath(mapId, group, i));
  return out;
}

/** The curve one picture rides: up, held, down. */
function opacityAt(seconds: number): number {
  if (seconds < FADE_IN_SECONDS) return clamp01(seconds / FADE_IN_SECONDS);
  const held = seconds - FADE_IN_SECONDS;
  if (held < HOLD_SECONDS) return 1;
  return clamp01(1 - (held - HOLD_SECONDS) / FADE_OUT_SECONDS);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** The map's own name, or the raw id for a map this build does not know. */
function nameOf(mapId: string): string {
  try {
    return findMap(mapId).name;
  } catch {
    return mapId;
  }
}

/** The map's definition, or null for an id this build does not know. */
function defOf(mapId: string): ReturnType<typeof findMap>['def'] | null {
  try {
    return findMap(mapId).def;
  } catch {
    return null;
  }
}
//#endregion
