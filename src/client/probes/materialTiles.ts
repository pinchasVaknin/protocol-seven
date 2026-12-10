import * as THREE from 'three';
import { MATERIAL_KEYS, type MaterialKey } from '../../shared/world/maps/types';
import { surfaceOf } from '../../shared/world/maps/materials';
import { materialBaseColor } from '../../shared/world/maps/albedo';
import { isImageBacked, ProceduralTextures } from '../engine/ProceduralTextures';

/**
 * The material tiles page: the sixteen procedural surfaces, as files.
 *
 * The map studio is a separate project. It draws a brush as a flat swatch of the material's
 * base colour, which was honest while the materials *were* flat colour and noise — and stopped
 * being honest the day they were given relief. A path laid as one box with `clayTile` and a
 * `uvScale` already reads as paving in the game; the studio is the only place it does not.
 *
 * The fix is not to port the sixteen painters into the studio. There would then be two of
 * them, they would drift, and the drift would be invisible until a map looked wrong in the
 * game and right in the editor. So the painters stay here, the *output* is exported, and the
 * studio shows the game's own pixels.
 *
 * `window.__materialTiles.tile(key)` returns one material: the colour tile, the normal tile
 * where there is one, and the four numbers the studio would otherwise copy by hand — how far
 * a tile stretches, how deep it is cut, what colour it is and what it costs a bullet.
 *
 * `normal` is null for `hazard` and `accent`, and that is a statement rather than a gap: they
 * are paint on flat steel. A consumer that treats null as "not exported yet" has misread it.
 */

/** Anisotropy is a sampler setting and changes no pixel, so a 1×1 context is the whole renderer. */
const canvas = document.createElement('canvas');
canvas.width = 1;
canvas.height = 1;
const renderer = new THREE.WebGLRenderer({ canvas });
const textures = new ProceduralTextures(renderer);

const note = document.createElement('div');
note.textContent = `${MATERIAL_KEYS.filter((key) => !isImageBacked(key)).length} materials painted. Driven by scripts/export-material-tiles.mjs.`;
note.style.padding = '12px';
document.body.appendChild(note);

export interface ExportedTile {
  readonly key: MaterialKey;
  /** Metres of world space per texture repeat. The studio's `repeat` divides by this. */
  readonly worldScale: number;
  /** Relief depth the normal was cut at. Zero means the surface is paint and `normal` is null. */
  readonly bump: number;
  /** The albedo the painter started from, 0xRRGGBB. */
  readonly baseColor: number;
  /** Penetration cost per metre, in a weapon's `penetration` units. 1.0 is poured concrete. */
  readonly penetrationDensity: number;
  /** The colour tile, 256×256, as a PNG data URL. */
  readonly colour: string;
  /** The tangent-space normal tile as a PNG data URL, or null for a painted surface. */
  readonly normal: string | null;
}

function tile(key: MaterialKey): ExportedTile {
  const profile = textures.get(key);
  const png = (texture: THREE.Texture): string => {
    const image = texture.image as HTMLCanvasElement;
    return image.toDataURL('image/png');
  };
  return {
    key,
    worldScale: profile.worldScale,
    bump: profile.bump,
    baseColor: materialBaseColor(key),
    penetrationDensity: surfaceOf(key).penetrationDensity,
    colour: png(profile.texture),
    normal: profile.normal === null ? null : png(profile.normal),
  };
}

declare global {
  interface Window {
    __materialTiles?: { keys: readonly MaterialKey[]; tile: (key: MaterialKey) => ExportedTile };
  }
}

// The studio's own four are pictures it already has; exporting their flat placeholders would hand
// it a worse copy of each under the same names.
window.__materialTiles = { keys: MATERIAL_KEYS.filter((key) => !isImageBacked(key)), tile };
