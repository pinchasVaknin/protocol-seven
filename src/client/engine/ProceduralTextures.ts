/**
 * All surface detail is generated in code (brief S2): no texture packs, no CDN.
 *
 * Each material is a tiling CanvasTexture built from seeded value noise plus a small
 * amount of authored structure (panel lines, floor grid, hazard stripes). Seeds are
 * fixed so a build always looks identical — decoration must not depend on Math.random.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { logger } from '../../shared/core/Log';
import { Rng } from '../../shared/core/Rng';
import { paintedTile, tiledTexture } from './CanvasTile';
import { MATERIAL_KEYS, type MaterialKey } from '../../shared/world/maps/types';
import { materialBaseColor } from '../../shared/world/maps/albedo';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface MaterialProfile {
  /** Metres of world space per texture repeat. */
  readonly worldScale: number;
  readonly texture: THREE.Texture;
  /**
   * The tangent-space normal map derived from `texture`, or null for a material whose detail
   * is paint rather than relief.
   *
   * Null is not an optimisation, it is a statement: hazard chevrons and the accent stripe are
   * painted onto a flat surface, and giving them relief would light them as ridges that are
   * not there.
   */
  readonly normal: THREE.Texture | null;
  /** How deep the relief was cut, in the units `heightToNormal` takes. Zero means none. */
  readonly bump: number;
}

/** What a material is: one painter, how far a tile of it stretches, and how deep it is cut. */
interface MaterialRecipe {
  readonly paint: (ctx: CanvasRenderingContext2D, rng: Rng, base: number) => void;
  readonly worldScale: number;
  /**
   * Relief depth, fed to `heightToNormal` as the gradient's multiplier.
   *
   * It is in the table rather than a constant because the painters disagree about what their
   * luminance *means*. A dark line in `brick` is a mortar course that really is recessed, and
   * a dark band in `hazard` is paint on flat steel. The derivation cannot tell the two apart,
   * so the author does: 0 for a surface whose pattern is pigment, higher the deeper the real
   * groove.
   *
   * Chosen by eye, but against a measurement rather than a feeling. Under a key 40 degrees off
   * a wall's normal, with the hemisphere behind it, a value here makes the shading of a three
   * metre square of that surface vary by some percentage; the band that reads as a surface
   * rather than as noise is roughly **7 to 10 per cent rms**, and every material below is the
   * value that lands in it. Two sit above it on purpose and say so where they stand.
   */
  readonly bump: number;
  /** Set on a material painted from image files: the file name it loads, without extension. */
  readonly image?: string;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The square the painters draw in. Every length in a painter is in these units. */
const TEX_SIZE = 256;

/**
 * Pixels per painter unit (2026-12-26, "sharper textures").
 *
 * At one, a wall's tile held 128 pixels a metre and anything within arm's reach was a smear. The
 * canvas is scaled instead of the painters, so a brick is still the size it was and its edges are
 * twice as fine. An image-backed material keeps one: its canvas is a flat colour until the
 * author's picture replaces it.
 */
const DETAIL = 2;

const log = logger('ProceduralTextures');

/**
 * Every material, as a painter and a repeat length.
 *
 * `satisfies Record<MaterialKey, MaterialRecipe>` is what makes this exhaustive: a material key
 * added to `world/maps/types.ts` without a recipe here is a compile error rather than a surface
 * that silently paints nothing. The painters are function declarations below, so they are hoisted
 * and this table may read them at module load.
 */
const RECIPES = {
  concrete: { paint: (ctx, rng, base) => paintConcrete(ctx, rng, base, 0.13), worldScale: 2, bump: 3 },
  // The same cast surface as `concrete`, painted with more contrast, so it needs less to cut
  // the same depth — and more than this turns its stains into dents.
  concreteDark: { paint: (ctx, rng, base) => paintConcrete(ctx, rng, base, 0.16), worldScale: 2, bump: 2.2 },
  floor: { paint: paintFloor, worldScale: 2, bump: 2.5 },
  metal: { paint: paintMetal, worldScale: 1, bump: 2.5 },
  // Chevrons are paint on flat steel.
  hazard: { paint: paintHazard, worldScale: 1, bump: 0 },
  // A painted stripe, and nothing more.
  accent: { paint: paintAccent, worldScale: 1, bump: 0 },
  // A moulded tread, and above the band on purpose: the pattern *is* the depth.
  rubber: { paint: paintRubber, worldScale: 1, bump: 4 },
  // 2 m per repeat gives four courses of brick a metre, which reads at running speed.
  brick: { paint: paintBrick, worldScale: 2, bump: 3.5 },
  // Held down. Corroded steel really is pitted, but most of this painter's contrast is stain,
  // and stain cut as deep as brick's courses reads as a crater field.
  rust: { paint: paintRust, worldScale: 2.4, bump: 2 },
  // Openwork: the deepest of the sixteen, and at the knee of its own curve — past 2 the bars
  // stop getting deeper and start growing round rims.
  grate: { paint: paintGrate, worldScale: 1, bump: 2 },

  // ---- M8 -------------------------------------------------------------
  // 3 m per repeat: a desert street is a big flat surface and a 1 m tile on it
  // reads as a chequerboard the moment you sprint down the lane.
  sand: { paint: paintSand, worldScale: 3, bump: 3 },
  plaster: { paint: paintPlaster, worldScale: 2.4, bump: 3.5 },
  clayTile: { paint: paintClayTile, worldScale: 1.4, bump: 3.5 },
  wood: { paint: paintWood, worldScale: 1.6, bump: 3 },
  asphalt: { paint: paintAsphalt, worldScale: 3, bump: 3 },
  paintedSteel: { paint: paintPaintedSteel, worldScale: 2.4, bump: 2.5 },
  // The studio's four. Each starts as a flat tile of its base colour with a flat relief map, and
  // `loadImages` swaps the author's pictures in; `bump` is 1 only so a relief map exists to swap.
  grass: { paint: paintFlat, worldScale: 2, bump: 1, image: 'grass' },
  dirt: { paint: paintFlat, worldScale: 3, bump: 1, image: 'dirt' },
  pavers: { paint: paintFlat, worldScale: 1.5, bump: 1, image: 'pavers' },
  ashlar: { paint: paintFlat, worldScale: 2.5, bump: 1, image: 'ashlar' },
} satisfies Record<MaterialKey, MaterialRecipe>;
//#endregion

// ================================== CLASS ProceduralTextures ================================== \\
//#region Class ProceduralTextures
export class ProceduralTextures {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly cache = new Map<MaterialKey, MaterialProfile>();
  private readonly maxAnisotropy: number;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(renderer: THREE.WebGLRenderer) {
    this.maxAnisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    for (const key of MATERIAL_KEYS) this.cache.set(key, this.build(key));
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** Shared with anything else that builds a CanvasTexture: the weapon, decals, Fx. */
  get anisotropy(): number {
    return this.maxAnisotropy;
  }

  get(key: MaterialKey): MaterialProfile {
    const found = this.cache.get(key);
    if (found === undefined) throw new Error(`No procedural material for "${key}"`);
    return found;
  }

  /**
   * Swaps the author's pictures into the materials that have them.
   *
   * The only place a material costs a download, and it is eight small files for four materials.
   * The textures already exist and are already on every material built from them, so nothing has
   * to wait for this: each tile shows its base colour until its picture arrives, then updates in
   * place. A file that fails to load leaves the base colour and says so once.
   */
  loadImages(baseUrl = '/materials/'): Promise<void> {
    const loader = new THREE.ImageLoader();
    const load = (url: string): Promise<HTMLImageElement | null> =>
      new Promise((resolve) => {
        loader.load(url, resolve, undefined, () => {
          log.warn(`material image ${url} did not load; its base colour stays.`);
          resolve(null);
        });
      });
    const jobs: Promise<void>[] = [];
    for (const key of MATERIAL_KEYS) {
      const image = (RECIPES[key] as MaterialRecipe).image;
      if (image === undefined) continue;
      const profile = this.get(key);
      jobs.push(
        Promise.all([load(`${baseUrl}${image}.png`), load(`${baseUrl}${image}_n.png`)]).then(([colour, normal]) => {
          if (colour !== null) {
            profile.texture.image = colour;
            profile.texture.needsUpdate = true;
          }
          if (normal !== null && profile.normal !== null) {
            profile.normal.image = normal;
            profile.normal.needsUpdate = true;
          }
        }),
      );
    }
    return Promise.all(jobs).then(() => undefined);
  }

  dispose(): void {
    for (const profile of this.cache.values()) {
      profile.texture.dispose();
      profile.normal?.dispose();
    }
    this.cache.clear();
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private build(key: MaterialKey): MaterialProfile {
    const detail = isImageBacked(key) ? 1 : DETAIL;
    const ctx = paintedTile(TEX_SIZE * detail, 'textures');
    if (detail !== 1) ctx.scale(detail, detail);

    // A distinct but fixed seed per material.
    const rng = new Rng(0x0be7a704 ^ hashString(key));
    const recipe = RECIPES[key];
    recipe.paint(ctx, rng, materialBaseColor(key));

    return {
      worldScale: recipe.worldScale,
      bump: recipe.bump,
      texture: this.makeTexture(ctx.canvas),
      normal: recipe.bump > 0 ? this.makeNormal(ctx.canvas, recipe.bump) : null,
    };
  }

  /** The tiling, mipmapped, sRGB wrapper every painted tile ends up in. */
  /**
   * A world surface's tile: the shared sRGB wrapper, then the mipmap chain.
   *
   * The chain is what this one has instead of a `repeat` (BACKLOG #58). A world surface is seen
   * from any distance and a weapon's is seen from one, so this is the copy that needs filtering
   * and the other two are the copies that scale the tile.
   */
  private makeTexture(canvas: HTMLCanvasElement): THREE.Texture {
    const texture = tiledTexture(canvas, this.maxAnisotropy);
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    return texture;
  }

  /**
   * The relief of a painted tile, as a second tile beside it.
   *
   * The colour canvas is *copied onto this one* and read back here rather than read where it
   * was painted. That is deliberate: the painters are pinned by a command log in the test, and
   * a `getImageData` added to their canvas would change every one of those sixteen checksums
   * while changing nothing about what the surface looks like.
   */
  private makeNormal(colour: HTMLCanvasElement, bump: number): THREE.Texture {
    const size = colour.width;
    const ctx = paintedTile(size, 'normal maps');
    ctx.drawImage(colour, 0, 0);
    const img = ctx.getImageData(0, 0, size, size);
    const relief = new Uint8ClampedArray(img.data.length);
    heightToNormal(img.data, relief, size, bump);
    img.data.set(relief);
    ctx.putImageData(img, 0, 0);

    const texture = tiledTexture(ctx.canvas, this.maxAnisotropy);
    // A normal is a direction, not a colour. An sRGB transfer on the way in would bend every
    // one of them toward the surface and read as relief that flattens as it gets steeper.
    texture.colorSpace = THREE.NoColorSpace;
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    return texture;
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** True for a material painted from image files rather than by a painter. */
export function isImageBacked(key: MaterialKey): boolean {
  return (RECIPES[key] as MaterialRecipe).image !== undefined;
}

/**
 * A tangent-space normal map from the luminance of a painted tile.
 *
 * The tile is read as a height field — bright is proud, dark is recessed — which is true of
 * every painter here that has real relief to describe, because each one draws its grooves by
 * darkening them: the mortar in `brick`, the grid in `floor`, the slots in `grate`. A painter
 * whose pattern is pigment rather than depth says so with `bump: 0` and never reaches this.
 *
 * **Why the y gradient is not negated and the x one is.** A surface normal from a height field
 * is `(-dh/du, -dh/dv, 1)`. `u` runs with the canvas's x, so that term is negated as written.
 * `v` does not: `CanvasTexture` uploads with `flipY`, so the canvas's first row is the top of
 * the texture and `v` decreases as canvas y increases. `dh/dv` is therefore `-dh/dy`, and the
 * two negatives leave the y term positive.
 *
 * Sampling wraps on both axes. The colour tiles are seamless by construction — `blotches`
 * redraws across all four edges to keep them that way — and a normal map that did not wrap
 * would put a lit crease along every tile boundary of every wall in the game.
 *
 * `src` and `out` are separate buffers because the pass reads each texel's neighbours; in
 * place, the first row written would corrupt the second row's gradient.
 */
export function heightToNormal(
  src: Uint8ClampedArray,
  out: Uint8ClampedArray,
  size: number,
  bump: number,
): void {
  const height = (x: number, y: number): number => {
    const p = (((y + size) % size) * size + ((x + size) % size)) * 4;
    // Rec. 709 luminance, normalised. The painters work in grey, so the weights rarely matter;
    // they matter for `hazard`-like saturated paint, which is exactly what `bump: 0` excludes.
    return (0.2126 * (src[p] ?? 0) + 0.7152 * (src[p + 1] ?? 0) + 0.0722 * (src[p + 2] ?? 0)) / 255;
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = height(x + 1, y) - height(x - 1, y);
      const dy = height(x, y + 1) - height(x, y - 1);
      const nx = -dx * bump;
      const ny = dy * bump;
      const inv = 1 / Math.hypot(nx, ny, 1);
      const p = (y * size + x) * 4;
      out[p] = nx * inv * 127.5 + 127.5;
      out[p + 1] = ny * inv * 127.5 + 127.5;
      out[p + 2] = inv * 127.5 + 127.5;
      out[p + 3] = 255;
    }
  }
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
// -- painters ---------------------------------------------------------------

function paintConcrete(ctx: CanvasRenderingContext2D, rng: Rng, base: number, grain: number): void {
  fill(ctx, base);
  // Large soft blotches, then fine grain, then a few pits. Cheap but reads as concrete.
  blotches(ctx, rng, 26, 22, 70, 0.06);
  grainNoise(ctx, rng, grain);
  speckle(ctx, rng, 900, 0.35, 1.6);
}

function paintFloor(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  blotches(ctx, rng, 18, 30, 90, 0.05);
  grainNoise(ctx, rng, 0.1);

  // 1 m grid inside a 2 m tile: one interior line plus the tile edges.
  ctx.strokeStyle = 'rgba(12,14,17,0.55)';
  ctx.lineWidth = 2;
  for (let i = 0; i <= 2; i++) {
    const p = (i / 2) * TEX_SIZE;
    line(ctx, p, 0, p, TEX_SIZE);
    line(ctx, 0, p, TEX_SIZE, p);
  }
  // A lighter inner bevel so the grid does not read as a flat decal.
  ctx.strokeStyle = 'rgba(255,255,255,0.05)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 2; i++) {
    const p = (i / 2) * TEX_SIZE + 2;
    line(ctx, p, 0, p, TEX_SIZE);
    line(ctx, 0, p, TEX_SIZE, p);
  }
  speckle(ctx, rng, 500, 0.25, 1.4);
}

function paintMetal(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  // Brushed streaks.
  for (let i = 0; i < 700; i++) {
    const y = rng.float() * TEX_SIZE;
    const w = rng.range(20, 140);
    const x = rng.float() * TEX_SIZE;
    const a = rng.range(0.02, 0.08);
    ctx.fillStyle = rng.chance(0.5) ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`;
    ctx.fillRect(x, y, w, 1);
  }
  // Panel seams.
  ctx.strokeStyle = 'rgba(10,12,15,0.7)';
  ctx.lineWidth = 3;
  strokeRect(ctx, 4, 4, TEX_SIZE - 8, TEX_SIZE - 8);
  ctx.strokeStyle = 'rgba(255,255,255,0.06)';
  ctx.lineWidth = 1;
  strokeRect(ctx, 6, 6, TEX_SIZE - 12, TEX_SIZE - 12);
  // Bolts in the corners.
  for (const [bx, by] of [
    [16, 16],
    [TEX_SIZE - 16, 16],
    [16, TEX_SIZE - 16],
    [TEX_SIZE - 16, TEX_SIZE - 16],
  ] as const) {
    ctx.fillStyle = 'rgba(20,22,26,0.85)';
    disc(ctx, bx, by, 4);
    ctx.fillStyle = 'rgba(180,186,196,0.35)';
    disc(ctx, bx - 0.8, by - 0.8, 2.4);
  }
  grainNoise(ctx, rng, 0.06);
}

function paintHazard(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  ctx.save();
  ctx.fillStyle = '#ffb340';
  // 45-degree stripes, drawn wide enough to survive the rotation.
  ctx.translate(TEX_SIZE / 2, TEX_SIZE / 2);
  ctx.rotate(Math.PI / 4);
  ctx.translate(-TEX_SIZE, -TEX_SIZE);
  const band = TEX_SIZE / 4;
  for (let i = 0; i < 8; i++) {
    ctx.fillRect(i * band * 2, 0, band, TEX_SIZE * 2);
  }
  ctx.restore();
  // Wear: knock the stripes back so they are not screaming.
  ctx.fillStyle = 'rgba(20,23,28,0.28)';
  ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);
  grainNoise(ctx, rng, 0.1);
  speckle(ctx, rng, 700, 0.4, 2);
}

function paintAccent(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  grainNoise(ctx, rng, 0.08);
  ctx.fillStyle = '#ffb340';
  ctx.fillRect(0, TEX_SIZE * 0.46, TEX_SIZE, TEX_SIZE * 0.08);
  ctx.fillStyle = 'rgba(255,179,64,0.18)';
  ctx.fillRect(0, TEX_SIZE * 0.4, TEX_SIZE, TEX_SIZE * 0.2);
}

function paintRubber(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  grainNoise(ctx, rng, 0.14);
  // Studded mat.
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  const pitch = TEX_SIZE / 16;
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      disc(ctx, (x + 0.5) * pitch, (y + 0.5) * pitch, pitch * 0.24);
    }
  }
  ctx.fillStyle = 'rgba(255,255,255,0.04)';
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      disc(ctx, (x + 0.5) * pitch - 0.7, (y + 0.5) * pitch - 0.7, pitch * 0.16);
    }
  }
}

/**
 * Running bond brickwork, eight courses to the tile.
 *
 * Every brick is tinted individually from the seeded stream, which is what stops a
 * repeating texture from reading as a repeating texture: the eye finds the wrong-coloured
 * brick before it finds the tile boundary.
 */
function paintBrick(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  const courses = 8;
  const courseH = TEX_SIZE / courses;
  const brickW = TEX_SIZE / 4;
  const mortar = 2;

  for (let row = 0; row < courses; row++) {
    const y = row * courseH;
    // Running bond: alternate courses shift by half a brick.
    const offset = row % 2 === 0 ? 0 : brickW * 0.5;
    for (let col = -1; col < 5; col++) {
      const x = col * brickW + offset;
      const shade = rng.range(0.78, 1.18);
      const warm = rng.chance(0.22);
      const r = Math.round((warm ? 150 : 118) * shade);
      const g = Math.round((warm ? 92 : 82) * shade);
      const b = Math.round((warm ? 70 : 72) * shade);
      ctx.fillStyle = `rgb(${clamp255(r)},${clamp255(g)},${clamp255(b)})`;
      ctx.fillRect(x + mortar, y + mortar, brickW - mortar * 2, courseH - mortar * 2);
    }
  }
  // Soot and damp, heavier low down: an industrial wall is dirtiest at its base.
  const grad = ctx.createLinearGradient(0, 0, 0, TEX_SIZE);
  grad.addColorStop(0, 'rgba(12,14,17,0.04)');
  grad.addColorStop(1, 'rgba(12,14,17,0.30)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);
  blotches(ctx, rng, 14, 26, 74, 0.07);
  grainNoise(ctx, rng, 0.09);
  speckle(ctx, rng, 500, 0.28, 1.5);
}

/** Corroded container plate: ribs, bloom rust, and paint that lost the argument. */
function paintRust(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  blotches(ctx, rng, 22, 20, 64, 0.12);

  // Vertical corrugation. The ribs are what make a container a container.
  const pitch = TEX_SIZE / 8;
  for (let i = 0; i < 8; i++) {
    const x = i * pitch;
    ctx.fillStyle = 'rgba(255,255,255,0.055)';
    ctx.fillRect(x, 0, pitch * 0.34, TEX_SIZE);
    ctx.fillStyle = 'rgba(0,0,0,0.20)';
    ctx.fillRect(x + pitch * 0.62, 0, pitch * 0.30, TEX_SIZE);
  }

  // Rust bloom: warm patches eating through, with darker pitting inside them.
  for (let i = 0; i < 34; i++) {
    const x = rng.float() * TEX_SIZE;
    const y = rng.float() * TEX_SIZE;
    const r = rng.range(6, 26);
    ctx.fillStyle = `rgba(${Math.round(rng.range(120, 176))},${Math.round(rng.range(62, 96))},34,${rng.range(0.18, 0.42).toFixed(3)})`;
    disc(ctx, x, y, r);
    ctx.fillStyle = 'rgba(46,26,16,0.30)';
    disc(ctx, x + rng.spread() * r * 0.4, y + rng.spread() * r * 0.4, r * 0.35);
  }
  grainNoise(ctx, rng, 0.13);
  speckle(ctx, rng, 900, 0.4, 2.2);
}

/**
 * Catwalk grating: a steel lattice over near-black.
 *
 * Painted rather than modelled with holes, because the collision scheme is capsule versus
 * oriented box (S4.3) and a deck whose silhouette disagreed with what you can stand on
 * would be worse than an opaque one. What the holes buy is the *read*: you can tell you are
 * above something.
 */
function paintGrate(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  const bars = 8;
  const pitch = TEX_SIZE / bars;
  // Load-bearing bars: thicker, brighter on their top edge.
  for (let i = 0; i < bars; i++) {
    const x = i * pitch;
    ctx.fillStyle = 'rgba(122,130,142,0.92)';
    ctx.fillRect(x, 0, pitch * 0.30, TEX_SIZE);
    ctx.fillStyle = 'rgba(198,206,218,0.35)';
    ctx.fillRect(x, 0, pitch * 0.10, TEX_SIZE);
  }
  // Cross ties: thinner, and set back so the lattice reads as having depth.
  for (let i = 0; i < bars; i++) {
    const y = i * pitch;
    ctx.fillStyle = 'rgba(88,95,106,0.80)';
    ctx.fillRect(0, y, TEX_SIZE, pitch * 0.16);
  }
  // Frame edge, so a deck panel has a boundary rather than fading into the next one.
  ctx.strokeStyle = 'rgba(140,148,160,0.55)';
  ctx.lineWidth = 3;
  strokeRect(ctx, 2, 2, TEX_SIZE - 4, TEX_SIZE - 4);
  grainNoise(ctx, rng, 0.1);
  speckle(ctx, rng, 400, 0.35, 1.8);
}

// -- M8 painters ------------------------------------------------------------

/**
 * Wind-rippled sand. Dunes' ground, and most of what the eye sees on that map.
 *
 * The ripples are the whole job. A flat noise field at this world scale reads as a
 * beige fog with no sense of direction or speed; low-amplitude sine bands crossing the
 * tile give the ground a grain that tells you how fast you are moving over it. Two
 * bands at different frequencies and a slight angle keep the pattern from resolving
 * into stripes.
 */
/** A flat tile of the base colour: what an image-backed material is until its picture loads. */
function paintFlat(ctx: CanvasRenderingContext2D, _rng: Rng, base: number): void {
  fill(ctx, base);
}

function paintSand(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  blotches(ctx, rng, 20, 30, 96, 0.05);

  ctx.save();
  ctx.translate(TEX_SIZE / 2, TEX_SIZE / 2);
  ctx.rotate(0.28);
  ctx.translate(-TEX_SIZE, -TEX_SIZE);
  for (let i = 0; i < 64; i++) {
    const y = (i / 64) * TEX_SIZE * 2;
    const a = 0.035 + Math.abs(Math.sin(i * 0.7)) * 0.035;
    ctx.fillStyle = `rgba(255,240,210,${a.toFixed(3)})`;
    ctx.fillRect(0, y, TEX_SIZE * 2, 2.2);
    ctx.fillStyle = `rgba(96,72,46,${(a * 0.8).toFixed(3)})`;
    ctx.fillRect(0, y + 3, TEX_SIZE * 2, 1.6);
  }
  ctx.restore();

  // Grit and the odd pebble, so the surface has a scale close up as well as far away.
  grainNoise(ctx, rng, 0.09);
  speckle(ctx, rng, 1400, 0.24, 1.8);
  for (let i = 0; i < 26; i++) {
    ctx.fillStyle = `rgba(${Math.round(rng.range(120, 160))},${Math.round(rng.range(100, 130))},80,0.5)`;
    disc(ctx, rng.float() * TEX_SIZE, rng.float() * TEX_SIZE, rng.range(1.2, 3.2));
  }
}

/**
 * Sun-bleached mud plaster over block. Dunes' walls.
 *
 * Warm, matte and slightly uneven, with the block courses only just visible through the
 * render — the point is that a village wall reads as *hand-finished*, which is what makes
 * it a different building material from Foundry's fired brick rather than a recolour.
 */
function paintPlaster(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  blotches(ctx, rng, 24, 26, 84, 0.07);

  // Block courses, ghosted: four courses to the tile, mortar barely darker.
  const courses = 4;
  const courseH = TEX_SIZE / courses;
  ctx.strokeStyle = 'rgba(120,98,70,0.22)';
  ctx.lineWidth = 2;
  for (let row = 1; row < courses; row++) line(ctx, 0, row * courseH, TEX_SIZE, row * courseH);
  ctx.strokeStyle = 'rgba(120,98,70,0.14)';
  for (let row = 0; row < courses; row++) {
    const x = ((row % 2) * 0.5 + 0.25) * TEX_SIZE;
    line(ctx, x, row * courseH, x, (row + 1) * courseH);
  }

  // Spalled patches where the render has come off and the darker block shows through.
  for (let i = 0; i < 12; i++) {
    const x = rng.float() * TEX_SIZE;
    const y = rng.float() * TEX_SIZE;
    ctx.fillStyle = `rgba(150,120,88,${rng.range(0.16, 0.34).toFixed(3)})`;
    disc(ctx, x, y, rng.range(5, 18));
  }
  // Dust collecting low, the way it does on every wall in a dry place.
  const grad = ctx.createLinearGradient(0, 0, 0, TEX_SIZE);
  grad.addColorStop(0, 'rgba(255,238,206,0.06)');
  grad.addColorStop(1, 'rgba(126,102,72,0.18)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);
  grainNoise(ctx, rng, 0.08);
  speckle(ctx, rng, 600, 0.22, 1.5);
}

/** Baked clay roof tile. Dunes' roofs and window lintels: the map's one saturated note. */
function paintClayTile(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  const rows = 6;
  const rowH = TEX_SIZE / rows;
  const tileW = TEX_SIZE / 5;
  for (let row = 0; row < rows; row++) {
    const y = row * rowH;
    const offset = row % 2 === 0 ? 0 : tileW * 0.5;
    for (let col = -1; col < 6; col++) {
      const x = col * tileW + offset;
      const shade = rng.range(0.82, 1.16);
      ctx.fillStyle = `rgb(${clamp255(154 * shade)},${clamp255(86 * shade)},${clamp255(58 * shade)})`;
      ctx.fillRect(x + 1.5, y + 1.5, tileW - 3, rowH - 3);
      // A highlight on the crown of each tile, so the run reads as barrel-shaped.
      ctx.fillStyle = 'rgba(255,214,168,0.12)';
      ctx.fillRect(x + 1.5, y + 1.5, tileW - 3, rowH * 0.22);
    }
  }
  ctx.fillStyle = 'rgba(40,24,16,0.18)';
  for (let row = 1; row < rows; row++) ctx.fillRect(0, row * rowH - 1.5, TEX_SIZE, 3);
  grainNoise(ctx, rng, 0.1);
  speckle(ctx, rng, 500, 0.3, 1.6);
}

/** Weathered plank. Market stalls, doors, carts, and Depot's pallets. */
function paintWood(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  const planks = 6;
  const plankW = TEX_SIZE / planks;
  for (let i = 0; i < planks; i++) {
    const x = i * plankW;
    const shade = rng.range(0.8, 1.2);
    ctx.fillStyle = `rgb(${clamp255(122 * shade)},${clamp255(92 * shade)},${clamp255(58 * shade)})`;
    ctx.fillRect(x + 1, 0, plankW - 2, TEX_SIZE);
    // Grain: long streaks along the plank, a couple of knots.
    for (let s = 0; s < 26; s++) {
      const sx = x + rng.range(2, plankW - 4);
      const sy = rng.float() * TEX_SIZE;
      const h = rng.range(20, 110);
      ctx.fillStyle = rng.chance(0.5)
        ? `rgba(60,42,24,${rng.range(0.06, 0.18).toFixed(3)})`
        : `rgba(220,192,148,${rng.range(0.04, 0.12).toFixed(3)})`;
      ctx.fillRect(sx, sy, 1.4, h);
    }
    if (rng.chance(0.4)) {
      const kx = x + plankW * 0.5;
      const ky = rng.float() * TEX_SIZE;
      ctx.fillStyle = 'rgba(48,32,18,0.55)';
      disc(ctx, kx, ky, rng.range(2.4, 4.4));
    }
  }
  // Plank gaps, which is where the shape actually comes from.
  ctx.fillStyle = 'rgba(24,16,10,0.6)';
  for (let i = 0; i <= planks; i++) ctx.fillRect(i * plankW - 1, 0, 2, TEX_SIZE);
  grainNoise(ctx, rng, 0.07);
}

/**
 * Cracked asphalt with painted bay lines. Depot's yard.
 *
 * **The base colour is no longer chosen here** (playtest round 4, F9). It comes from
 * `MATERIAL_BASE_COLOR`, and the reason is the paragraph that used to be in this place: it
 * said the near-black albedo was deliberate, because "a ground that reflects much of anything
 * flattens the pools into a uniform grey". That premise is wrong. Albedo multiplies the
 * irradiance, so it cannot change the ratio between a mast pool and the gap between two masts
 * — `npm run readability` measures that at 2.60x across the yard, unchanged by this. Fill is
 * what flattens pools, because fill is added; and the fill is precisely what the two previous
 * "Depot is too dark" passes raised, while this number sat five times below Foundry's floor and
 * multiplied all of it away.
 *
 * What stays true from the old note is the *look*: the bay lines are still the brightest thing
 * in the tile, the aggregate is still two-thirds pale flecks against dark, and the cracks are
 * unchanged. Those are texture. The number they are laid over is albedo, and it is the number
 * that decides whether the yard is visible at all.
 */
function paintAsphalt(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  blotches(ctx, rng, 22, 24, 80, 0.07);
  // Aggregate.
  for (let i = 0; i < 2400; i++) {
    const a = rng.range(0.05, 0.22);
    ctx.fillStyle = rng.chance(0.6) ? `rgba(150,156,166,${a})` : `rgba(10,11,13,${a * 1.6})`;
    ctx.fillRect(rng.float() * TEX_SIZE, rng.float() * TEX_SIZE, rng.range(0.8, 2.4), rng.range(0.8, 2.4));
  }
  // Cracks: a few random walks across the tile.
  ctx.strokeStyle = 'rgba(8,9,11,0.7)';
  ctx.lineWidth = 1.6;
  for (let c = 0; c < 5; c++) {
    let x = rng.float() * TEX_SIZE;
    let y = rng.float() * TEX_SIZE;
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (let s = 0; s < 14; s++) {
      x += rng.spread() * 18;
      y += rng.range(6, 20);
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  // One painted bay line per tile, worn.
  ctx.fillStyle = 'rgba(226,214,178,0.30)';
  ctx.fillRect(TEX_SIZE * 0.5 - 4, 0, 8, TEX_SIZE);
  ctx.fillStyle = 'rgba(24,26,31,0.35)';
  for (let i = 0; i < 40; i++) {
    ctx.fillRect(TEX_SIZE * 0.5 - 4, rng.float() * TEX_SIZE, 8, rng.range(1, 5));
  }
  grainNoise(ctx, rng, 0.07);
}

/**
 * Painted container plate: corrugated like `rust`, but the paint is still winning.
 *
 * Cool blue-green rather than warm oxide, so a Depot stack reads as a different object
 * from a Foundry one even though both are 6 m of corrugated steel. The ribs are the same
 * pitch deliberately — that is what a shipping container is.
 */
function paintPaintedSteel(ctx: CanvasRenderingContext2D, rng: Rng, base: number): void {
  fill(ctx, base);
  blotches(ctx, rng, 16, 22, 70, 0.08);

  const pitch = TEX_SIZE / 8;
  for (let i = 0; i < 8; i++) {
    const x = i * pitch;
    ctx.fillStyle = 'rgba(190,214,218,0.10)';
    ctx.fillRect(x, 0, pitch * 0.34, TEX_SIZE);
    ctx.fillStyle = 'rgba(0,0,0,0.26)';
    ctx.fillRect(x + pitch * 0.62, 0, pitch * 0.3, TEX_SIZE);
  }
  // Rust creeping in at the seams rather than across the panel.
  for (let i = 0; i < 18; i++) {
    const x = rng.float() * TEX_SIZE;
    const y = rng.float() * TEX_SIZE;
    ctx.fillStyle = `rgba(${Math.round(rng.range(110, 150))},${Math.round(rng.range(62, 84))},40,${rng.range(0.1, 0.26).toFixed(3)})`;
    disc(ctx, x, y, rng.range(4, 14));
  }
  // Stencilled block, knocked back — a container always has something painted on it.
  ctx.fillStyle = 'rgba(214,226,228,0.16)';
  ctx.fillRect(TEX_SIZE * 0.18, TEX_SIZE * 0.4, TEX_SIZE * 0.1, TEX_SIZE * 0.16);
  ctx.fillRect(TEX_SIZE * 0.33, TEX_SIZE * 0.4, TEX_SIZE * 0.1, TEX_SIZE * 0.16);
  ctx.fillRect(TEX_SIZE * 0.48, TEX_SIZE * 0.4, TEX_SIZE * 0.1, TEX_SIZE * 0.16);
  grainNoise(ctx, rng, 0.1);
  speckle(ctx, rng, 700, 0.32, 2);
}

// -- primitives -------------------------------------------------------------

function fill(ctx: CanvasRenderingContext2D, hex: number): void {
  ctx.fillStyle = `#${hex.toString(16).padStart(6, '0')}`;
  ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);
}

function line(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number): void {
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
}

function strokeRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.stroke();
}

function disc(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * Per-pixel value noise. Drawn wrapped so the tile is seamless: the lattice indexes
 * modulo the tile size, so opposite edges sample the same corners.
 *
 * Three scales: a broad tone, a mottle a quarter of its size, and a per-pixel grain. The broad one
 * was two thirds of the whole until 2026-12-26, and that was the smear on every wall: soft
 * quarter-metre blobs, repeated with the tile, over nothing sharp enough to read as a surface.
 */
function grainNoise(ctx: CanvasRenderingContext2D, rng: Rng, amount: number): void {
  const size = TEX_SIZE * DETAIL;
  const img = ctx.getImageData(0, 0, size, size);
  const data = img.data;
  const tone = noiseField(rng, size, 32 * DETAIL);
  const mottle = noiseField(rng, size, 8 * DETAIL);
  const scale = 2 * amount * 255;
  for (let i = 0; i < tone.length; i++) {
    const n = (tone[i] ?? 0) * 0.22 + (mottle[i] ?? 0) * 0.33 + rng.float() * 0.45;
    const delta = (n - 0.5) * scale;
    const p = i * 4;
    data[p] = clamp255((data[p] ?? 0) + delta);
    data[p + 1] = clamp255((data[p + 1] ?? 0) + delta);
    data[p + 2] = clamp255((data[p + 2] ?? 0) + delta);
  }
  ctx.putImageData(img, 0, 0);
}

/** One wrapped octave of smooth value noise, 0 to 1, with a corner every `lattice` pixels. */
function noiseField(rng: Rng, size: number, lattice: number): Float32Array {
  const cells = size / lattice;
  const grid = new Float32Array(cells * cells);
  for (let i = 0; i < grid.length; i++) grid[i] = rng.float();
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const y0 = Math.floor(y / lattice);
    const fy = smooth(y / lattice - y0);
    const row = y0 * cells;
    const next = ((y0 + 1) % cells) * cells;
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x / lattice);
      const x1 = (x0 + 1) % cells;
      const fx = smooth(x / lattice - x0);
      const top = lerp(grid[row + x0] ?? 0, grid[row + x1] ?? 0, fx);
      const bottom = lerp(grid[next + x0] ?? 0, grid[next + x1] ?? 0, fx);
      out[y * size + x] = lerp(top, bottom, fy);
    }
  }
  return out;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function blotches(
  ctx: CanvasRenderingContext2D,
  rng: Rng,
  count: number,
  rMin: number,
  rMax: number,
  alpha: number,
): void {
  for (let i = 0; i < count; i++) {
    const x = rng.float() * TEX_SIZE;
    const y = rng.float() * TEX_SIZE;
    const r = rng.range(rMin, rMax);
    const dark = rng.chance(0.6);
    const grad = ctx.createRadialGradient(x, y, 0, x, y, r);
    const tint = dark ? '0,0,0' : '255,255,255';
    grad.addColorStop(0, `rgba(${tint},${alpha})`);
    grad.addColorStop(1, `rgba(${tint},0)`);
    ctx.fillStyle = grad;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
    // Wrap: redraw across each edge so the tile stays seamless.
    for (const [ox, oy] of [
      [-TEX_SIZE, 0],
      [TEX_SIZE, 0],
      [0, -TEX_SIZE],
      [0, TEX_SIZE],
    ] as const) {
      const g2 = ctx.createRadialGradient(x + ox, y + oy, 0, x + ox, y + oy, r);
      g2.addColorStop(0, `rgba(${tint},${alpha})`);
      g2.addColorStop(1, `rgba(${tint},0)`);
      ctx.fillStyle = g2;
      ctx.fillRect(x + ox - r, y + oy - r, r * 2, r * 2);
    }
  }
}

function speckle(ctx: CanvasRenderingContext2D, rng: Rng, count: number, alpha: number, size: number): void {
  for (let i = 0; i < count; i++) {
    const x = rng.float() * TEX_SIZE;
    const y = rng.float() * TEX_SIZE;
    const a = rng.float() * alpha;
    ctx.fillStyle = rng.chance(0.65) ? `rgba(0,0,0,${a})` : `rgba(255,255,255,${a})`;
    ctx.fillRect(x, y, rng.range(0.6, size), rng.range(0.6, size));
  }
}

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
//#endregion
