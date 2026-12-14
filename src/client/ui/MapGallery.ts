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
 * The round under the pictures follows the real readiness: the map's build chunks, its model
 * files, and then the world itself being built and its shaders compiled behind the pictures.
 * It reaches the target only when all of that is done, and the hit is the cut. `LoadingScreen` already states the rule this inherits -- a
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
import { makeIconSvg } from './WeaponIcons';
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
/**
 * The pacing, which is a decision and not a default.
 *
 * It used to be 0.35 up, 0.7 held, 0.35 down -- 1.4 seconds a picture -- and the human read
 * that as dry: "the change between pictures feels a bit too fast, it should be a little more
 * cinematic" (2026-12-14). It is now a shade under three seconds, which is long enough for a
 * picture to be looked at rather than registered, and the fades are long enough to read as
 * dissolves. Two of these is the minimum a launch holds for, so this is also the floor on how
 * long a launch takes with everything already cached: about five and a half seconds.
 */
export const FADE_IN_SECONDS = 0.6;

/** Held at full, seconds. The next picture is fetched during this. */
export const HOLD_SECONDS = 1.6;

/** Back down to black, seconds. */
export const FADE_OUT_SECONDS = 0.6;

/**
 * How much the picture grows across its time on screen.
 *
 * A photograph held for three seconds is a freeze; the same photograph drifting slowly into
 * the frame is a shot. Three per cent over the whole picture, which is below what the eye
 * reads as movement and above what it reads as still.
 */
const PUSH = 0.03;

/**
 * The rifle, side on and pointing down the range: butt, body, grip, magazine, barrel.
 *
 * One path of plain rectangles rather than a drawing. At the size this is shown it has to
 * read as a rifle in a glance and from the corner of the eye, and an outline with detail
 * in it reads as a smudge.
 */
const RIFLE_PATH =
  'M2 14 L12 11 L12 20 L2 18 Z M12 11 H38 V19 H12 Z M20 19 H26 L24 26 L18 25 Z ' +
  'M28 19 H36 L35 27 H27 Z M38 13 H60 V16 H38 Z M54 9 H57 V13 H54 Z M20 7 H34 V11 H20 Z';

/** The round itself: a case with an ogive on the nose, flying right. */
const BULLET_PATH = 'M0 2.5 H3 V9.5 H0 Z M3 2 H12 C18 2 21.5 4.5 23 6 C21.5 7.5 18 10 12 10 H3 Z';

/** One picture, end to end. */
export const PICTURE_SECONDS = FADE_IN_SECONDS + HOLD_SECONDS + FADE_OUT_SECONDS;

/** How far down the range the round may get while there is still something to load. */
export const APPROACH = 0.84;

/** The last stretch, from where the round waits into the target, seconds. */
export const STRIKE_SECONDS = 0.35;

/** The hit, held long enough to be seen before the cut to the world. */
export const IMPACT_SECONDS = 0.25;

/**
 * The earliest the last shot is taken, into the last picture: where its fade to black would have
 * begun. The strike and the hit take the fade's place, so the last picture runs as long as the
 * others and the cut to the world has no black in it.
 */
const STRIKE_AT = FADE_IN_SECONDS + HOLD_SECONDS;

/** How fast a last picture that had begun to fade comes back, seconds. */
const RECOVER_SECONDS = 0.2;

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

  /** Off screen, one picture ahead: fetched and decoded before it is wanted. */
  private readonly ahead: HTMLImageElement;
  private readonly caption: HTMLElement;
  private readonly range: HTMLElement;
  private readonly round: SVGSVGElement;
  private readonly trail: HTMLElement;

  /** The pictures in rotation, in order. At least one: a map always has its hero. */
  private paths: readonly string[] = [];
  private index = 0;
  private elapsed = 0;
  private seen = 0;

  /** How far down the range the round has got. It only ever rises. */
  private flown = 0;

  /** When in the last picture the shot into the target starts; null until the world is up. */
  private strikeAt: number | null = null;

  /** Where the round was when it did. */
  private strikeFrom = 0;

  /** The picture's opacity, kept so a fading last picture can come back from where it is. */
  private opacity = 0;

  /** Asked to end: the gallery closes at the end of a picture, never inside one. */
  private closing = false;

  /** It has. The launch reads this and cuts then. */
  private ended = false;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(host: HTMLElement) {
    this.root = el('div', 'op-gallery');
    this.root.hidden = true;

    this.picture = document.createElement('img');
    this.picture.className = 'op-gallery__shot';
    // The next picture is fetched and decoded a whole picture early, off screen. Setting a
    // src on the visible element and hoping was a black frame at every change -- measured
    // at 0 natural width on the switch even for a file already in the cache, and seconds of
    // black for one still arriving behind the map's own files (the human, 2026-12-14).
    this.ahead = document.createElement('img');
    this.ahead.className = 'op-gallery__ahead';
    this.ahead.alt = '';
    this.ahead.setAttribute('aria-hidden', 'true');
    // Decorative: the caption below says where this is, and a screen reader does not need the
    // same sentence twice.
    this.picture.alt = '';

    this.caption = el('p', 'op-gallery__caption');

    // The meter is a rifle, a round in flight and a target: how far the round has flown is
    // how much of the *world* is up, and the hit is the end of the loading. Two text glyphs
    // stood in for the rifle and the target at first and read as punctuation; they are
    // drawn now, and big enough to see (the human, 2026-12-14).
    this.range = el('div', 'op-gallery__range');
    const rifle = makeIconSvg(RIFLE_PATH, '0 0 64 28', 'op-gallery__rifle');
    const lane = el('div', 'op-gallery__lane');
    this.trail = el('div', 'op-gallery__trail');
    this.round = makeIconSvg(BULLET_PATH, '0 0 24 12', 'op-gallery__round');
    const rail = el('div', 'op-gallery__rail');
    lane.append(rail, this.trail, this.round);
    const target = el('div', 'op-gallery__target');
    this.range.append(rifle, lane, target);

    // The name goes above the picture and the meter below it: the first thing read and the
    // last thing checked, with the map itself between them.
    this.root.append(this.picture, this.ahead, this.caption, this.range);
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

  /**
   * Has it finished? Only then may the launch cut to the world.
   *
   * The pictures used to be a fixed roll that the launch cut out of the moment the map was
   * ready, which put the cut inside a fade and, when the map took longer than the roll, ran
   * the gallery out and left the player looking at black. The roll has no end now: the
   * question "is the world up" is asked where it can be answered without anyone noticing --
   * at the change of a picture -- and the answer is what stops it.
   */
  get closed(): boolean {
    return this.ended;
  }

  /** The world is up. See the picture out, put the round through the target, then stop. */
  requestClose(): void {
    this.closing = true;
  }

  /** Put the gallery up for a map about to be loaded, in the mode it will be played in. */
  show(mapId: string, modeId: GameModeId): void {
    this.paths = pathsFor(mapId, modeId);
    this.index = 0;
    this.elapsed = 0;
    this.seen = 0;
    this.flown = 0;
    this.strikeAt = null;
    this.strikeFrom = 0;
    this.opacity = 0;
    this.closing = false;
    this.ended = false;
    this.caption.textContent = nameOf(mapId);
    this.range.dataset['hit'] = '0';
    this.trail.style.width = '0%';
    this.round.style.left = '0%';
    this.picture.src = this.paths[0] ?? '';
    this.readAhead();
    this.picture.style.opacity = '0';
    this.picture.style.transform = 'scale(1)';
    this.root.hidden = false;
  }

  /**
   * One frame: advance the rotation and show how far the loading has got.
   *
   * `dt` is the render pass's, not a clock of this screen's own. `ratio` is the real
   * readiness, clamped: a caller that counts past its own total cannot overfill the bar.
   */
  update(dt: number, ratio: number): void {
    if (this.root.hidden || this.ended) return;

    const step = Math.max(0, dt);
    this.elapsed += step;
    // The last picture is the one on screen once the world is up and the minimum is met.
    if (this.strikeAt === null && this.closing && this.seen + 1 >= MINIMUM_PICTURES) {
      this.strikeAt = Math.min(Math.max(this.elapsed, STRIKE_AT), PICTURE_SECONDS);
      this.strikeFrom = this.flown;
    }
    if (this.strikeAt === null && this.elapsed >= PICTURE_SECONDS && this.paths.length > 0) {
      // One picture a frame, however long the frame was. `Game.draw` does not clamp its `dt`
      // from above, so a tab that was hidden for a minute comes back with a minute of it; a
      // loop here would count sixty pictures no monitor ever displayed, and `shown` is the
      // number the launch's minimum is read from. The overshoot is dropped with it.
      this.elapsed = 0;
      this.seen += 1;
      this.index = (this.index + 1) % this.paths.length;
      this.picture.src = this.paths[this.index] ?? '';
      this.readAhead();
    }
    this.drawPicture(step);
    this.drawRound(clamp01(ratio));
    if (this.strikeAt !== null && this.elapsed >= this.strikeAt + STRIKE_SECONDS + IMPACT_SECONDS) {
      this.seen += 1;
      this.ended = true;
    }
  }

  hide(): void {
    this.root.hidden = true;
    this.ahead.removeAttribute('src');
    // Let go of the bytes: a picture nobody is looking at is a decoded bitmap nobody needs.
    this.picture.removeAttribute('src');
  }

  dispose(): void {
    this.root.remove();
  }

  /** The picture's fade and push. The last one does not go to black: the cut is from it. */
  private drawPicture(step: number): void {
    const last = this.strikeAt !== null && this.elapsed >= FADE_IN_SECONDS;
    this.opacity = last ? Math.min(1, this.opacity + step / RECOVER_SECONDS) : opacityAt(this.elapsed);
    this.picture.style.opacity = String(this.opacity);
    // Driven from the rotation's own elapsed seconds rather than a CSS animation, for the
    // same reason the fade is: a tab nobody is looking at must not be running this.
    const through = clamp01(this.elapsed / PICTURE_SECONDS);
    this.picture.style.transform = `scale(${(1 + PUSH * through).toFixed(4)})`;
  }

  /**
   * The round. While loading it follows the work, paced across the minimum pictures so a map
   * that loads at once does not park it in front of the target; it never gets ahead of either.
   * The stretch into the target is flown only at the end.
   *
   * It never flies back down the range: the work and the *amount* of work are discovered as the
   * launch runs, so the honest ratio can fall even though nothing was undone, and a meter that
   * goes backwards reads as broken (the human, 2026-12-14).
   */
  private drawRound(ratio: number): void {
    if (this.strikeAt !== null && this.elapsed >= this.strikeAt) {
      const k = clamp01((this.elapsed - this.strikeAt) / STRIKE_SECONDS);
      this.flown = Math.max(this.flown, this.strikeFrom + (1 - this.strikeFrom) * k * k);
    } else {
      const paced = clamp01((this.seen + this.elapsed / PICTURE_SECONDS) / MINIMUM_PICTURES);
      this.flown = Math.max(this.flown, APPROACH * Math.min(ratio, paced));
    }
    const at = `${(this.flown * 100).toFixed(1)}%`;
    this.round.style.left = at;
    this.trail.style.width = at;
    this.range.dataset['hit'] = this.flown >= 1 ? '1' : '0';
  }

  /** Put the picture after this one through the browser, so its turn costs nothing. */
  private readAhead(): void {
    if (this.paths.length < 2) return;
    this.ahead.src = this.paths[(this.index + 1) % this.paths.length] ?? '';
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/** The rotation for this map in this mode, or the hero alone for a map with no gallery. */
export function galleryPaths(mapId: string, modeId: GameModeId): readonly string[] {
  return pathsFor(mapId, modeId);
}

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
