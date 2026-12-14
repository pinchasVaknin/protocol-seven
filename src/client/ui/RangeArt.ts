/**
 * The drawings of the loading meter: the rifle, the round and the target (`MapGallery`).
 *
 * Paths only, coloured by class in `app.css`. The meter's behaviour is the gallery's; nothing
 * here reads or moves anything.
 */

// =========================================== TYPES ============================================ \\
//#region Types
/** One filled path, and which of the sheet's tones it takes. */
type Part = readonly [tone: string, d: string];
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * A rifle, side on and pointing down the range. A little larger than life where it reads: a
 * long barrel, a deep curved magazine, a scope and a ported muzzle brake.
 */
const RIFLE: readonly Part[] = [
  // Stock, with its cheek rest and the cut through it.
  ['steel', 'M2 25 L16 23 L20 20 H36 L40 23 H47 V35 H38 L12 47 H2 Z'],
  ['shade', 'M9 30 H32 L12 40 H9 Z'],
  // Receiver, rail and ejection port.
  ['steel', 'M47 22 H100 V34 L96 37 H47 Z'],
  ['steel', 'M50 19 H53 V22 H50 Z M56 19 H59 V22 H56 Z M90 19 H93 V22 H90 Z M96 19 H99 V22 H96 Z'],
  ['shade', 'M70 25 H88 V29 H70 Z'],
  // Scope on its two mounts: eyepiece, tube, turret, objective.
  ['steel', 'M50 7 H58 L61 9 H86 L90 6 H103 V17 H90 L86 14 H61 L58 16 H50 Z'],
  ['steel', 'M70 5 H77 V9 H70 Z M62 14 H67 V22 H62 Z M80 14 H85 V22 H80 Z'],
  ['glow', 'M101 7 H103 V16 H101 Z'],
  // Grip, trigger guard, trigger.
  ['grip', 'M52 37 H64 L59 56 H48 Z'],
  ['steel', 'M63 37 H79 V39 L76 45 H66 L63 40 Z M66 39 V42 L67 43 H75 L77 39 Z'],
  ['steel', 'M69 37 H72 L71 42 H69 Z'],
  // Magazine, curved, with its ribs.
  ['grip', 'M79 37 H94 C95 47 99 54 106 59 L96 64 C87 57 81 48 79 37 Z'],
  ['shade', 'M83 44 L94 43 L95 45 L84 46 Z M87 52 L98 50 L99 52 L89 54 Z'],
  // Handguard and its vents.
  ['steel', 'M100 23 H148 L152 26 V32 L148 35 H100 Z'],
  ['shade', 'M105 27 H113 V31 H105 Z M117 27 H125 V31 H117 Z M129 27 H137 V31 H129 Z M141 27 H146 V31 H141 Z'],
  // Barrel, gas block with the front sight, muzzle brake and its ports.
  ['steel', 'M152 26.5 H182 V31.5 H152 Z'],
  ['steel', 'M156 17 H159 L161 27 H154 Z'],
  ['steel', 'M181 24 H198 V34 H181 Z'],
  ['shade', 'M185 24 H187.5 V34 H185 Z M191 24 H193.5 V34 H191 Z'],
  // The one line of colour.
  ['glow', 'M51 32.5 H96 V34 H51 Z'],
];

/** Light along the top of the gunmetal, falling away underneath: top to bottom. */
const METAL: readonly (readonly [offset: string, colour: string])[] = [
  ['0', '#e8eef4'],
  ['0.35', '#9aa8b6'],
  ['0.7', '#5a6674'],
  ['1', '#3a434e'],
];

/** The flash at the muzzle, as the round leaves. */
const FLASH: readonly Part[] = [
  ['flash', 'M0 12 L13 9 L10 1 L19 8 L34 12 L19 16 L10 23 L13 15 Z'],
];

/** The round in flight: the bullet alone, its case stayed in the rifle. */
const BULLET: readonly Part[] = [
  ['brass', 'M0 2 H10 C16 2 21 3.6 24 5 C21 6.4 16 8 10 8 H0 Z'],
  ['shade', 'M3 2 H4.5 V8 H3 Z'],
];

/** The target's rings, outside in: centre 20,20. */
const RINGS: readonly (readonly [tone: string, radius: number])[] = [
  ['paper', 19],
  ['ink', 14.5],
  ['paper', 10],
  ['bull', 5],
];
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
export function rifleSvg(): SVGSVGElement {
  const svg = drawing('op-gallery__rifle', '0 0 200 66', RIFLE);
  const gradient = document.createElementNS(SVG_NS, 'linearGradient');
  gradient.setAttribute('id', 'op-gun-metal');
  // Over the whole drawing rather than each path, so the parts are lit as one object.
  gradient.setAttribute('gradientUnits', 'userSpaceOnUse');
  gradient.setAttribute('x1', '0');
  gradient.setAttribute('y1', '6');
  gradient.setAttribute('x2', '0');
  gradient.setAttribute('y2', '60');
  for (const [offset, colour] of METAL) {
    const stop = document.createElementNS(SVG_NS, 'stop');
    stop.setAttribute('offset', offset);
    stop.setAttribute('stop-color', colour);
    gradient.appendChild(stop);
  }
  svg.appendChild(gradient);
  return svg;
}

export function flashSvg(): SVGSVGElement {
  return drawing('op-gallery__flash', '0 0 34 24', FLASH);
}

export function bulletSvg(): SVGSVGElement {
  return drawing('op-gallery__round', '0 0 24 10', BULLET);
}

/**
 * Half of the target, `top` or `bottom`. Each is the whole set of rings, cut to its half by the
 * sheet along one ragged line, so the two come apart where the round went through.
 */
export function targetHalfSvg(half: 'top' | 'bottom'): SVGSVGElement {
  const svg = frame(`op-gallery__half op-gallery__half--${half}`, '0 0 40 40');
  for (const [tone, radius] of RINGS) {
    const ring = document.createElementNS(SVG_NS, 'circle');
    ring.setAttribute('cx', '20');
    ring.setAttribute('cy', '20');
    ring.setAttribute('r', String(radius));
    ring.setAttribute('class', `op-art--${tone}`);
    svg.appendChild(ring);
  }
  return svg;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function frame(className: string, viewBox: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

function drawing(className: string, viewBox: string, parts: readonly Part[]): SVGSVGElement {
  const svg = frame(className, viewBox);
  for (const [tone, d] of parts) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', `op-art--${tone}`);
    if (tone === 'steel') path.setAttribute('fill-rule', 'evenodd');
    svg.appendChild(path);
  }
  return svg;
}
//#endregion
