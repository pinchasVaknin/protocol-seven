/**
 * The objective icons: a diamond with the place's letter in it, over the place itself.
 *
 * Asked for by the human on 2026-12-26. They follow the place on the screen and are seen through
 * walls; off the screen they wait at its edge with an arrow. Either side of the diamond is a
 * stripe cut to the diamond's own edge, and the two fill from the bottom while a bomb is planted
 * or defused or a flag is taken.
 *
 * `MatchObjectives` decides what is marked and how far along it is, and with it who may be told.
 * This file only draws, and the colours are the palette's own CSS variables, so a colourblind
 * mode reaches it without being asked.
 *
 * Cost: one small SVG per place, moved by `transform`. Every other write is change-guarded.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { makeScreenPoint, projectToScreen, type Mat4 } from '../../shared/ui/ScreenProjection';
import { el } from './Dom';
import { viewport } from './Viewport';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** Whose colour: the palette's friendly, hostile or neutral. */
export type MarkTone = 'friendly' | 'hostile' | 'neutral';

/** One place to mark. Mutable and reused: it is rewritten every frame. */
export interface ObjectiveMark {
  shown: boolean;
  /** The letter in the diamond, or `BOMB_GLYPH`. */
  label: string;
  /** Where the icon hangs in the world, and how wide the place under it is. */
  x: number;
  y: number;
  z: number;
  radius: number;
  tone: MarkTone;
  /** 0..1 on the side stripes, in `fillTone`. */
  progress: number;
  fillTone: MarkTone;
  /** Pulses: a contested flag, a bomb that is ticking. */
  urgent: boolean;
  /** Not what the round is about any more. */
  dim: boolean;
}

/** One mark's elements, and what was last written to them. */
interface MarkView {
  readonly root: HTMLElement;
  readonly glyph: SVGElement;
  readonly fills: readonly SVGElement[];
  readonly arrow: SVGElement;
  readonly distance: HTMLElement;
  className: string;
  label: string;
  metres: number;
  progress: number;
  opacity: number;
  arrowDeg: number;
  /** Where it stands on the screen, pixels, and whether it is waiting at the edge. */
  x: number;
  y: number;
  atEdge: boolean;
  /** 0 = over the place, 1 = docked above the crosshair because the player stands in it. */
  dock: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The label that draws a bomb instead of a letter. */
export const BOMB_GLYPH = 'BOMB';

/** The icon's size, as a share of the screen's height, up close and far away. */
const SIZE_NEAR = 0.105;
const SIZE_FAR = 0.07;
const NEAR_METRES = 10;
const FAR_METRES = 60;

/** How far from each edge of the screen an icon stops, as a share of its height. */
const EDGE = { side: 0.08, top: 0.15, bottom: 0.16 } as const;
/** Where the icon rests while the player stands inside the place, as shares of the screen. */
const DOCK_Y = 0.3;
const DOCK_PER_SECOND = 7;
/** Between two icons waiting at the same edge, in icon sizes. */
const EDGE_SPACING = 1.15;

/** Under the crosshair the icon would cover whoever is being aimed at, so it goes faint. */
const AIM_CLEAR_RADIUS = 0.06;
const AIM_CLEAR_OPACITY = 0.45;
const DIM_OPACITY = 0.4;

const SVG_NS = 'http://www.w3.org/2000/svg';
const DIAMOND = 'M0-38L38 0 0 38-38 0Z';
const DIAMOND_INNER = 'M0-31L31 0 0 31-31 0Z';
/** Drawn from the bottom up, so a stripe fills the way a glass does. */
const STRIPES = ['M-23 28L-51 0-23-28', 'M23 28L51 0 23-28'];
const ARROW = 'M0-66L10-54H-10Z';

/**
 * The letters, cut like a stencil: angular, and split where the strokes meet.
 *
 * Paths rather than a font, because the project ships none and a system font would be a
 * different letter on every machine. A label with no path here is set in text.
 */
const GLYPHS: Readonly<Record<string, string>> = {
  A: 'M-16 19L-5.5-19H5.5L16 19H8L0-9-8 19ZM-3.2 5H3.2L5.2 12H-5.2Z',
  B: 'M-14-19H-7V19H-14ZM-4.5-19H8L14-13V-6.5L9.5-1.5H-4.5V-8H6L7.5-9.5V-11L6-12.5H-4.5ZM-4.5 1.5H9.5L15 7V13L9 19H-4.5V12.5H6.5L8 11V9.5L6.5 8H-4.5Z',
  C: 'M14-6H7V-9L4-12H-4L-7-9V-1.5H-14V-12L-7-19H7L14-12ZM14 6V12L7 19H-7L-14 12V1.5H-7V9L-4 12H4L7 9V6Z',
  D: 'M-14-19H-7V19H-14ZM-4.5-19H6L14-11V11L6 19H-4.5V12H3L7 8V-8L3-12H-4.5Z',
  E: 'M-13-19H13V-12H-6V-3.5H-13ZM-13-1H9V5.5H-6V12H13V19H-13Z',
  [BOMB_GLYPH]: 'M-15-5H-6V17H-15ZM-4.5-5H4.5V17H-4.5ZM6-5H15V17H6ZM-9-8V-14H7V-19H11V-10H-5V-8Z',
};

const screenScratch = makeScreenPoint();
//#endregion

// =================================== CLASS ObjectiveMarkers =================================== \\
//#region Class ObjectiveMarkers
export class ObjectiveMarkers {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly element = el('div', 'hud-marks');

  /** By the mark's place in the list, which is fixed for a match. */
  private readonly views: MarkView[] = [];
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** One frame, through the camera the frame is about to be drawn with. */
  update(
    marks: readonly ObjectiveMark[],
    view: Mat4,
    proj: Mat4,
    camera: Readonly<{ x: number; y: number; z: number }>,
    dt: number,
  ): void {
    for (let i = 0; i < marks.length; i++) {
      const mark = marks[i];
      if (mark === undefined) continue;
      this.views[i] ??= this.build();
      const drawn = this.views[i] as MarkView;
      if (!mark.shown) {
        this.setClass(drawn, 'hud-mark');
        drawn.atEdge = false;
        continue;
      }
      const flat = Math.hypot(mark.x - camera.x, mark.z - camera.z);
      this.paint(drawn, mark, Math.round(flat));
      this.place(drawn, mark, view, proj, flat, dt);
    }
    for (let i = marks.length; i < this.views.length; i++) this.setClass(this.views[i] as MarkView, 'hud-mark');
  }

  reset(): void {
    for (const view of this.views) view.root.remove();
    this.views.length = 0;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private build(): MarkView {
    const root = el('div', 'hud-mark');
    const svg = shape('svg', { viewBox: '-70 -70 140 140', class: 'hud-mark__icon' });
    const arrow = shape('path', { d: ARROW, class: 'hud-mark__arrow' });
    const glyph = shape('g', { class: 'hud-mark__glyph' });
    const fills = STRIPES.map((d) => shape('path', { d, pathLength: '1', class: 'hud-mark__fill' }));
    svg.append(
      shape('path', { d: DIAMOND, class: 'hud-mark__body' }),
      shape('path', { d: DIAMOND_INNER, class: 'hud-mark__inner' }),
      ...STRIPES.map((d) => shape('path', { d, class: 'hud-mark__track' })),
      ...fills,
      glyph,
      arrow,
    );
    const distance = el('span', 'hud-mark__distance');
    root.append(svg, distance);
    this.element.append(root);
    return {
      root, glyph, fills, arrow, distance,
      className: 'hud-mark', label: '', metres: -1, progress: -1, opacity: -1, arrowDeg: NaN,
      x: 0, y: 0, atEdge: false, dock: 0,
    };
  }

  /** Everything about the icon but where it is. */
  private paint(drawn: MarkView, mark: ObjectiveMark, metres: number): void {
    this.setClass(
      drawn,
      `hud-mark is-shown is-${mark.tone} fill-${mark.fillTone}${mark.urgent ? ' is-urgent' : ''}`,
    );
    if (mark.label !== drawn.label) {
      drawn.label = mark.label;
      drawn.glyph.replaceChildren(glyphFor(mark.label));
    }
    if (metres !== drawn.metres) {
      drawn.metres = metres;
      drawn.distance.textContent = `${metres}m`;
    }
    const progress = Math.round(Math.max(0, Math.min(1, mark.progress)) * 200) / 200;
    if (progress !== drawn.progress) {
      drawn.progress = progress;
      for (const fill of drawn.fills) {
        fill.style.strokeDashoffset = String(1 - progress);
        fill.style.opacity = progress > 0 ? '1' : '0';
      }
    }
  }

  /** Over the place; at the edge of the screen towards it; or docked while standing in it. */
  private place(drawn: MarkView, mark: ObjectiveMark, view: Mat4, proj: Mat4, flat: number, dt: number): void {
    const w = viewport.width;
    const h = viewport.height;
    const far = Math.max(0, Math.min(1, (flat - NEAR_METRES) / (FAR_METRES - NEAR_METRES)));
    const size = lerp(SIZE_NEAR, SIZE_FAR, far) * h;
    const at = projectToScreen(view, proj, mark.x, mark.y, mark.z, w, h, screenScratch);

    const left = EDGE.side * h;
    const top = EDGE.top * h;
    const bottom = h - EDGE.bottom * h;
    const cx = w / 2;
    const cy = h / 2;
    // Behind the camera the projection is a mirror image, so the way there is the other way.
    const flip = at.behind ? -1 : 1;
    let dx = (at.x - cx) * flip;
    // Half the icon higher, so it stands on the point rather than over it.
    const dy = (at.y - size / 2 - cy) * flip;
    if (at.behind && dx === 0 && dy === 0) dx = 1;
    // How far along that line the edge is. Past 1 the place itself is inside it.
    const toSide = dx === 0 ? Infinity : (cx - left) / Math.abs(dx);
    const toEnd = dy === 0 ? Infinity : (dy < 0 ? cy - top : bottom - cy) / Math.abs(dy);
    const reach = Math.min(toSide, toEnd);
    const away = at.behind || reach < 1;
    const k = away ? reach : 1;

    const inside = flat < mark.radius;
    const step = Math.min(1, dt * DOCK_PER_SECOND);
    drawn.dock += ((inside ? 1 : 0) - drawn.dock) * step;
    if (Math.abs((inside ? 1 : 0) - drawn.dock) < 0.01) drawn.dock = inside ? 1 : 0;
    const x = cx + dx * k * (1 - drawn.dock);
    drawn.atEdge = away && !inside;
    drawn.x = x;
    drawn.y = lerp(cy + dy * k, h * DOCK_Y, drawn.dock);

    if (drawn.atEdge) this.stepAside(drawn, size * EDGE_SPACING);
    const y = drawn.y;
    // The element is 100 px square; see `.hud-mark`.
    drawn.root.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${(size / 100).toFixed(3)})`;

    this.pointArrow(drawn, away && !inside ? (Math.atan2(dx, -dy) * 180) / Math.PI : NaN);

    const aimed = !inside && !away && mark.progress <= 0 && Math.hypot(x - cx, y - cy) < AIM_CLEAR_RADIUS * h;
    this.setOpacity(drawn, aimed ? AIM_CLEAR_OPACITY : mark.dim ? DIM_OPACITY : 1);
  }

  /** Two places the same way off the screen wait one above the other, not one over the other. */
  private stepAside(drawn: MarkView, gap: number): void {
    for (const other of this.views) {
      if (other === drawn) return;
      if (!other.atEdge || Math.abs(other.x - drawn.x) >= gap) continue;
      const apart = drawn.y - other.y;
      if (Math.abs(apart) < gap) drawn.y = other.y + (apart < 0 ? -gap : gap);
    }
  }

  /** `NaN` takes it down. */
  private pointArrow(drawn: MarkView, degrees: number): void {
    const whole = Math.round(degrees);
    if (Object.is(whole, drawn.arrowDeg)) return;
    drawn.arrowDeg = whole;
    drawn.arrow.style.opacity = Number.isNaN(whole) ? '0' : '1';
    if (!Number.isNaN(whole)) drawn.arrow.setAttribute('transform', `rotate(${whole})`);
  }

  private setOpacity(drawn: MarkView, opacity: number): void {
    if (opacity === drawn.opacity) return;
    drawn.opacity = opacity;
    drawn.root.style.opacity = String(opacity);
  }

  private setClass(drawn: MarkView, className: string): void {
    if (className === drawn.className) return;
    drawn.className = className;
    drawn.root.className = className;
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
export function makeObjectiveMark(label: string): ObjectiveMark {
  return {
    shown: false, label, x: 0, y: 0, z: 0, radius: 0,
    tone: 'neutral', progress: 0, fillTone: 'neutral', urgent: false, dim: false,
  };
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function shape(tag: string, attributes: Readonly<Record<string, string>>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag) as SVGElement;
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function glyphFor(label: string): SVGElement {
  const d = GLYPHS[label];
  if (d !== undefined) return shape('path', { d });
  const text = shape('text', { y: '13' });
  text.textContent = label;
  return text;
}

function lerp(from: number, to: number, t: number): number {
  return from + (to - from) * t;
}
//#endregion
