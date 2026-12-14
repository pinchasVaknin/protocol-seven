/**
 * The map's own pictures, shown while it loads (fix plan §2.4).
 *
 * A camera's shutter opens on a picture, holds, closes to black on a line of light, and opens
 * on the next. The pictures are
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
import { bulletSvg, flashSvg, rifleSvg, targetHalfSvg } from './RangeArt';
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

/** One picture, end to end. */
export const PICTURE_SECONDS = FADE_IN_SECONDS + HOLD_SECONDS + FADE_OUT_SECONDS;

/** How far down the range the round may get while there is still something to load. */
export const APPROACH = 0.84;

/** The last stretch, from where the round waits into the target, seconds. */
export const STRIKE_SECONDS = 0.25;

/** The target tearing and the round leaving the screen, before the cut to the world. */
export const IMPACT_SECONDS = 0.35;

/** How far past the target the round has got by then, in viewport widths. */
const EXIT_VW = 60;

/** The muzzle flash, at the start of the first picture, seconds. */
const FLASH_SECONDS = 0.18;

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

  /** The two black blades over the picture, and the line of light where they meet. */
  private readonly blades: readonly HTMLElement[];
  private readonly seam: HTMLElement;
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

  /** How far the shutter is open, 0 to 1, kept so a closing last picture opens from where it is. */
  private open = 0;

  /** Asked to end: the gallery closes at the end of a picture, never inside one. */
  private closing = false;
  /** And not to see its picture out first. */
  private atOnce = false;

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
    this.blades = [el('div', 'op-gallery__blade op-gallery__blade--top'), el('div', 'op-gallery__blade op-gallery__blade--bottom')];
    this.seam = el('div', 'op-gallery__seam');

    // The meter is a rifle, a round in flight and a target: how far the round has flown is
    // how much of the *world* is up, and the hit is the end of the loading. Two text glyphs
    // stood in for the rifle and the target at first and read as punctuation; they are
    // drawn now, and big enough to see (the human, 2026-12-14).
    this.range = el('div', 'op-gallery__range');
    const gun = el('div', 'op-gallery__gun');
    gun.append(rifleSvg(), flashSvg());
    const lane = el('div', 'op-gallery__lane');
    this.trail = el('div', 'op-gallery__trail');
    this.round = bulletSvg();
    const rail = el('div', 'op-gallery__rail');
    // The target stands on the far end of the lane, so the meter's full is its centre and
    // the round goes through it rather than stopping in front of it. Over the round in the
    // tree: it goes in behind the near face and comes out the other side.
    const target = el('div', 'op-gallery__target');
    target.append(targetHalfSvg('top'), targetHalfSvg('bottom'));
    lane.append(rail, this.trail, this.round, target);
    this.range.append(gun, lane);

    // The name goes above the picture and the meter below it: the first thing read and the
    // last thing checked, with the map itself between them.
    this.root.append(this.picture, this.ahead, ...this.blades, this.seam, this.caption, this.range);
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

  /**
   * The world is up. See the picture out, put the round through the target, then stop.
   *
   * `atOnce` does not see the picture out. Online the match has already opened by the time this
   * is asked, so every further second of a picture is a second of the flyover nobody saw.
   */
  requestClose(atOnce = false): void {
    this.closing = true;
    this.atOnce = atOnce;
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
    this.open = 0;
    this.closing = false;
    this.atOnce = false;
    this.ended = false;
    this.caption.textContent = nameOf(mapId);
    this.range.dataset['hit'] = '0';
    this.range.dataset['fire'] = '0';
    this.trail.style.width = '0%';
    this.round.style.left = '0%';
    this.picture.src = this.paths[0] ?? '';
    this.readAhead();
    this.drawShutter();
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
      const earliest = this.atOnce ? FADE_IN_SECONDS : STRIKE_AT;
      this.strikeAt = Math.min(Math.max(this.elapsed, earliest), PICTURE_SECONDS);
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

  /** The shutter and the picture's push. The last one stays open: the cut is from it. */
  private drawPicture(step: number): void {
    const last = this.strikeAt !== null && this.elapsed >= FADE_IN_SECONDS;
    this.open = last ? Math.min(1, this.open + step / RECOVER_SECONDS) : openAt(this.elapsed);
    this.drawShutter();
    // Driven from the rotation's own elapsed seconds rather than a CSS animation, for the
    // same reason the shutter is: a tab nobody is looking at must not be running this.
    const through = clamp01(this.elapsed / PICTURE_SECONDS);
    this.picture.style.transform = `scale(${(1 + PUSH * through).toFixed(4)})`;
  }

  /** The blades cover what the shutter is not open, eased so they land softly. */
  private drawShutter(): void {
    const shut = 1 - this.open;
    const eased = shut * shut * (3 - 2 * shut);
    for (const blade of this.blades) blade.style.transform = `scaleY(${eased.toFixed(4)})`;
    // Only as the blades come together, and brightest when they meet.
    const lit = eased ** 6;
    this.seam.style.opacity = lit.toFixed(4);
    this.seam.style.transform = `scaleX(${eased.toFixed(4)})`;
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
    // Through the target and away off the screen; the meter itself stays full behind it.
    const past = this.strikeAt === null ? 0 : clamp01((this.elapsed - this.strikeAt - STRIKE_SECONDS) / IMPACT_SECONDS);
    this.round.style.left = past > 0.001 ? `calc(${at} + ${(past * EXIT_VW).toFixed(1)}vw)` : at;
    this.trail.style.width = at;
    this.range.dataset['fire'] = this.seen === 0 && this.elapsed > 0 && this.elapsed < FLASH_SECONDS ? '1' : '0';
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

/** The curve one picture rides: the shutter opening, open, closing. */
function openAt(seconds: number): number {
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
