import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MATERIAL_KEYS, type MaterialKey } from '../../shared/world/maps/types';
import { heightToNormal, ProceduralTextures } from './ProceduralTextures';

/**
 * The procedurally painted surfaces, pinned before unit C4's refactor.
 *
 * All sixteen materials are built from a seeded `Rng` into a canvas, so none of it needs a GPU
 * and only the canvas is out of reach on `environment: 'node'`. The fake below records every
 * drawing command *and* keeps a real pixel buffer, because the two halves of a painter are
 * different in kind: the authored structure — panel lines, hazard stripes, brick courses — is a
 * sequence of vector calls, while `grainNoise` is per-pixel value noise that reads and writes
 * `ImageData`. The command log holds the first and the pixel checksum holds the second.
 *
 * `build` is the function being replaced by a lookup table, and every one of its sixteen cases
 * is a painter plus a `worldScale`. The checksums below are what make that a provable no-op:
 * sixteen numbers, one per material. Retaken 2026-12-26, when the tiles doubled in detail and the
 * grain lost most of its broad tone.
 */

// ===================================== the recording canvas ===================================

const TEX_SIZE = 256;

/** The studio's four, painted from image files. They have no painter to pin, so the pins skip them. */
const IMAGE_BACKED: readonly string[] = ['grass', 'dirt', 'pavers', 'ashlar'];
const isPainted = (key: string): boolean => !IMAGE_BACKED.includes(key);

interface Op {
  readonly op: string;
  readonly args: readonly unknown[];
}

class RecordingContext {
  readonly ops: Op[] = [];
  /** The canvas this context belongs to, as the real one has. `makeNormal` reads it. */
  canvas: unknown;
  private buffer: Uint8ClampedArray | null = null;
  /** Pixels per painter unit. Kept beside the log rather than in it: it is the canvas's, not the painter's. */
  detail = 1;
  private gradients = 0;

  /** A real buffer the size of the canvas, so `grainNoise` reads and writes real numbers. */
  get pixels(): Uint8ClampedArray {
    const size = (this.canvas as { width: number }).width;
    this.buffer ??= new Uint8ClampedArray(size * size * 4);
    return this.buffer;
  }

  scale(x: number, y: number): void {
    expect(x).toBe(y);
    this.detail = x;
  }

  private push(op: string, ...args: unknown[]): void {
    this.ops.push({ op, args });
  }

  set fillStyle(v: unknown) {
    this.push('fillStyle=', typeof v === 'object' ? 'gradient' : v);
  }
  set strokeStyle(v: unknown) {
    this.push('strokeStyle=', v);
  }
  set lineWidth(v: unknown) {
    this.push('lineWidth=', v);
  }
  set globalCompositeOperation(v: unknown) {
    this.push('composite=', v);
  }

  private gradient(kind: string, args: number[]): unknown {
    const id = this.gradients++;
    this.push(kind, id, ...args);
    return { addColorStop: (at: number, color: string): void => this.push('addColorStop', id, at, color) };
  }

  createRadialGradient(...args: number[]): unknown {
    return this.gradient('radialGradient', args);
  }
  createLinearGradient(...args: number[]): unknown {
    return this.gradient('linearGradient', args);
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    this.push('fillRect', x, y, w, h);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.push('rect', x, y, w, h);
  }
  arc(x: number, y: number, r: number, a0: number, a1: number): void {
    this.push('arc', x, y, r, a0, a1);
  }
  moveTo(x: number, y: number): void {
    this.push('moveTo', x, y);
  }
  lineTo(x: number, y: number): void {
    this.push('lineTo', x, y);
  }
  translate(x: number, y: number): void {
    this.push('translate', x, y);
  }
  rotate(a: number): void {
    this.push('rotate', a);
  }
  beginPath(): void {
    this.push('beginPath');
  }
  stroke(): void {
    this.push('stroke');
  }
  fill(): void {
    this.push('fill');
  }
  save(): void {
    this.push('save');
  }
  restore(): void {
    this.push('restore');
  }

  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray; width: number; height: number } {
    this.push('getImageData', x, y, w, h);
    return { data: new Uint8ClampedArray(this.pixels), width: w, height: h };
  }

  putImageData(img: { data: Uint8ClampedArray }, x: number, y: number): void {
    this.push('putImageData', x, y);
    this.pixels.set(img.data);
  }

  /** The normal pass copies the colour tile onto its own canvas rather than reading that one. */
  drawImage(source: { ctx: RecordingContext }, x: number, y: number): void {
    this.push('drawImage', x, y);
    this.pixels.set(source.ctx.pixels);
  }
}

/** One recorder per material, in the order `MATERIAL_KEYS` builds them. */
let recorded: RecordingContext[];

beforeEach(() => {
  recorded = [];
  (globalThis as Record<string, unknown>).document = {
    createElement: () => {
      const ctx = new RecordingContext();
      recorded.push(ctx);
      // `ctx` is reachable from the canvas so the fake `drawImage` can find the source's pixels.
      const canvas = { width: 0, height: 0, getContext: () => ctx, ctx };
      ctx.canvas = canvas;
      return canvas;
    },
  };
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

function build(maxAnisotropy = 16): ProceduralTextures {
  const renderer = { capabilities: { getMaxAnisotropy: () => maxAnisotropy } } as unknown as THREE.WebGLRenderer;
  return new ProceduralTextures(renderer);
}

function fnv(text: string): number {
  let h = 0x811c_9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x0100_0193) >>> 0;
  }
  return h >>> 0;
}

/** The painter's whole command sequence, as one number. */
function commandSum(ctx: RecordingContext): number {
  return fnv(JSON.stringify(ctx.ops));
}

/** What `grainNoise` left in the pixel buffer. */
function pixelSum(ctx: RecordingContext): number {
  let h = 0x811c_9dc5;
  for (let i = 0; i < ctx.pixels.length; i++) {
    h ^= ctx.pixels[i] as number;
    h = Math.imul(h, 0x0100_0193) >>> 0;
  }
  return h >>> 0;
}

/**
 * The colour tiles, in build order.
 *
 * A material with relief builds a second canvas for its normal map, so `recorded` is no longer
 * one context per material. A normal pass opens with `drawImage` and a painter opens with its
 * base fill, which is what separates them — and it separates them without the test having to
 * know which materials asked for relief.
 */
function colourContexts(): RecordingContext[] {
  return recorded.filter((c) => c.ops[0]?.op !== 'drawImage');
}

/** The normal tiles, in the same order. */
function normalContexts(): RecordingContext[] {
  return recorded.filter((c) => c.ops[0]?.op === 'drawImage');
}

/** Every material, keyed, in build order. */
function byKey(): Map<MaterialKey, RecordingContext> {
  const map = new Map<MaterialKey, RecordingContext>();
  const colour = colourContexts();
  MATERIAL_KEYS.forEach((key, i) => map.set(key, colour[i] as RecordingContext));
  return map;
}

// ======================================== the test cases ======================================

describe('ProceduralTextures: the cache', () => {
  it('builds one texture for every material key, at construction', () => {
    const textures = build();
    expect(colourContexts().length).toBe(MATERIAL_KEYS.length);
    expect(MATERIAL_KEYS.length).toBe(20);
    for (const key of MATERIAL_KEYS) expect(textures.get(key).texture).toBeInstanceOf(THREE.CanvasTexture);
  });

  it('throws for a material it was never asked to build', () => {
    const textures = build();
    expect(() => textures.get('nope' as MaterialKey)).toThrow(/No procedural material/);
  });

  it('hands out the same profile object every time', () => {
    const textures = build();
    expect(textures.get('concrete')).toBe(textures.get('concrete'));
  });

  it('caps the anisotropy it shares with everything else at eight', () => {
    expect(build(16).anisotropy).toBe(8);
    expect(build(4).anisotropy).toBe(4);
  });

  it('puts that anisotropy on every texture', () => {
    const textures = build(4);
    for (const key of MATERIAL_KEYS) expect(textures.get(key).texture.anisotropy).toBe(4);
  });

  it('tiles every texture and mipmaps it', () => {
    const textures = build();
    for (const key of MATERIAL_KEYS) {
      const t = textures.get(key).texture;
      expect(t.wrapS, key).toBe(THREE.RepeatWrapping);
      expect(t.wrapT, key).toBe(THREE.RepeatWrapping);
      expect(t.generateMipmaps, key).toBe(true);
      expect(t.minFilter, key).toBe(THREE.LinearMipmapLinearFilter);
      expect(t.colorSpace, key).toBe(THREE.SRGBColorSpace);
    }
  });

  it('empties the cache on dispose', () => {
    const textures = build();
    textures.dispose();
    expect(() => textures.get('concrete')).toThrow();
  });
});

describe('ProceduralTextures: the world scale of each material', () => {
  it('is the authored metres per repeat', () => {
    const textures = build();
    const scales: Record<string, number> = {};
    for (const key of MATERIAL_KEYS) scales[key] = textures.get(key).worldScale;
    expect(scales).toEqual({
      concrete: 2,
      concreteDark: 2,
      floor: 2,
      metal: 1,
      hazard: 1,
      accent: 1,
      rubber: 1,
      brick: 2,
      rust: 2.4,
      grate: 1,
      sand: 3,
      plaster: 2.4,
      clayTile: 1.4,
      wood: 1.6,
      asphalt: 3,
      paintedSteel: 2.4,
      grass: 2,
      dirt: 3,
      pavers: 1.5,
      ashlar: 2.5,
    });
  });

  it('gives the big flat outdoor surfaces the longest repeat', () => {
    const textures = build();
    // A 1 m tile on a desert street reads as a chequerboard at a sprint.
    expect(textures.get('sand').worldScale).toBe(3);
    expect(textures.get('asphalt').worldScale).toBe(3);
    expect(textures.get('metal').worldScale).toBeLessThan(textures.get('sand').worldScale);
  });
});

describe('ProceduralTextures: what each painter draws', () => {
  it('issues the same command sequence for every material', () => {
    build();
    const sums: Record<string, number> = {};
    for (const [key, ctx] of byKey()) if (isPainted(key)) sums[key] = commandSum(ctx);
    expect(sums).toEqual({
      concrete: 2427820934,
      concreteDark: 3153087053,
      floor: 256745041,
      metal: 2951485656,
      hazard: 1554797396,
      accent: 4176813794,
      rubber: 2715564228,
      brick: 461984876,
      rust: 3468034993,
      grate: 3439553968,
      sand: 2947539479,
      plaster: 2227153677,
      clayTile: 954378639,
      wood: 4268088816,
      asphalt: 4189236605,
      paintedSteel: 174023066,
    });
  });

  it('leaves the same value noise in the pixels for every material', () => {
    build();
    const sums: Record<string, number> = {};
    for (const [key, ctx] of byKey()) if (isPainted(key)) sums[key] = pixelSum(ctx);
    expect(sums).toEqual({
      concrete: 3693367146,
      concreteDark: 2726410330,
      floor: 1652337360,
      metal: 599136223,
      hazard: 3447891385,
      accent: 4112149018,
      rubber: 2064697376,
      brick: 2223751019,
      rust: 432010048,
      grate: 3006352448,
      sand: 2102127545,
      plaster: 2984989683,
      clayTile: 1030361031,
      wood: 3929072953,
      asphalt: 3364974371,
      paintedSteel: 168418483,
    });
  });

  it('is identical across two builds, because every seed is fixed', () => {
    build();
    const first = [...byKey().values()].map(commandSum);
    recorded = [];
    build();
    expect([...byKey().values()].map(commandSum)).toEqual(first);
  });

  it('gives every material its own seed, so no two share a grain', () => {
    build();
    const sums = [...byKey().values()].map(commandSum);
    expect(new Set(sums).size).toBe(sums.length);
  });

  it('separates the two concretes by their grain alone', () => {
    build();
    const map = byKey();
    const light = map.get('concrete') as RecordingContext;
    const dark = map.get('concreteDark') as RecordingContext;
    // Same painter, so the same shape of command log...
    expect(light.ops.map((o) => o.op)).toEqual(dark.ops.map((o) => o.op));
    // ...and different numbers in it.
    expect(commandSum(light)).not.toBe(commandSum(dark));
  });

  it('starts every painter by filling the tile with its base colour', () => {
    build();
    for (const [key, ctx] of byKey()) {
      expect(ctx.ops[0]?.op, key).toBe('fillStyle=');
      expect(String(ctx.ops[0]?.args[0]), key).toMatch(/^#[0-9a-f]{6}$/);
      expect(ctx.ops[1], key).toEqual({ op: 'fillRect', args: [0, 0, TEX_SIZE, TEX_SIZE] });
    }
  });

  it('wraps every blotch across all four edges, so the tile stays seamless', () => {
    build();
    const concrete = byKey().get('concrete') as RecordingContext;
    const radial = concrete.ops.filter((o) => o.op === 'radialGradient');
    // 26 blotches, each drawn once in place and four times offset.
    expect(radial.length).toBe(26 * 5);
  });

  it('paints at two pixels a unit, and leaves an image-backed tile at one', () => {
    build();
    for (const [key, ctx] of byKey()) {
      const detail = isPainted(key) ? 2 : 1;
      expect(ctx.detail, key).toBe(detail);
      expect((ctx.canvas as { width: number }).width, key).toBe(TEX_SIZE * detail);
    }
  });

  it('keeps the grain seamless: no step across the tile edge that is not inside it too', () => {
    build();
    const ctx = byKey().get('concrete') as RecordingContext;
    const size = TEX_SIZE * 2;
    // Eight-pixel means, so what is compared is the mottle and not the per-pixel grain.
    const mean = (x: number, y: number): number => {
      let sum = 0;
      for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) sum += ctx.pixels[((y + j) * size + x + i) * 4] as number;
      return sum / 64;
    };
    let inside = 0;
    let across = 0;
    for (let y = 0; y < size; y += 8) {
      across = Math.max(across, Math.abs(mean(size - 8, y) - mean(0, y)));
      for (let x = 0; x < size - 8; x += 8) inside = Math.max(inside, Math.abs(mean(x + 8, y) - mean(x, y)));
    }
    expect(across).toBeLessThanOrEqual(inside);
  });

  it('runs the value noise exactly once per material', () => {
    build();
    for (const [key, ctx] of byKey()) {
      if (!isPainted(key)) continue;
      expect(ctx.ops.filter((o) => o.op === 'getImageData').length, key).toBe(1);
      expect(ctx.ops.filter((o) => o.op === 'putImageData').length, key).toBe(1);
    }
  });

  it('starts an image-backed material as a flat tile with a relief slot to fill', () => {
    const textures = build();
    for (const key of IMAGE_BACKED) {
      const profile = textures.get(key as MaterialKey);
      expect(profile.texture, key).toBeInstanceOf(THREE.CanvasTexture);
      expect(profile.normal, key).not.toBeNull();
    }
  });
});


describe('heightToNormal: the derivation', () => {
  const SIZE = 4;

  /** A tile whose luminance is whatever `h` says, as the RGBA buffer the pass reads. */
  function tile(h: (x: number, y: number) => number): Uint8ClampedArray {
    const src = new Uint8ClampedArray(SIZE * SIZE * 4);
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const p = (y * SIZE + x) * 4;
        const v = h(x, y) * 255;
        src[p] = v;
        src[p + 1] = v;
        src[p + 2] = v;
        src[p + 3] = 255;
      }
    }
    return src;
  }

  function run(src: Uint8ClampedArray, strength: number): Uint8ClampedArray {
    const out = new Uint8ClampedArray(SIZE * SIZE * 4);
    heightToNormal(src, out, SIZE, strength);
    return out;
  }

  /** The decoded normal at a texel, back in -1..1. */
  function at(out: Uint8ClampedArray, x: number, y: number): { x: number; y: number; z: number } {
    const p = (y * SIZE + x) * 4;
    return {
      x: ((out[p] as number) - 127.5) / 127.5,
      y: ((out[p + 1] as number) - 127.5) / 127.5,
      z: ((out[p + 2] as number) - 127.5) / 127.5,
    };
  }

  it('leaves a flat tile flat: straight out of the surface, and opaque', () => {
    const out = run(tile(() => 0.5), 1);
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const n = at(out, x, y);
        expect(n.x).toBeCloseTo(0, 2);
        expect(n.y).toBeCloseTo(0, 2);
        expect(n.z).toBeCloseTo(1, 2);
        expect(out[(y * SIZE + x) * 4 + 3]).toBe(255);
      }
    }
  });

  it('tilts away from a rise along x', () => {
    // Brighter to the right is higher to the right, so the surface faces left: -x.
    const out = run(tile((x) => x / SIZE), 1);
    expect(at(out, 1, 0).x).toBeLessThan(0);
    expect(at(out, 1, 0).y).toBeCloseTo(0, 2);
  });

  it('tilts away from a rise along y, in texture space rather than canvas space', () => {
    /**
     * Canvas y runs down the image and `CanvasTexture` uploads with `flipY`, so v runs the
     * other way: a texel that is lower on the canvas is *higher* in v. A height that grows
     * down the canvas therefore grows with -v, and the surface faces +y.
     */
    const out = run(tile((_x, y) => y / SIZE), 1);
    expect(at(out, 0, 1).y).toBeGreaterThan(0);
    expect(at(out, 0, 1).x).toBeCloseTo(0, 2);
  });

  it('wraps at every edge, so the normal map tiles with the colour tile', () => {
    // A ramp that is continuous across the seam must give the same normal either side of it.
    const out = run(tile((x) => (x === 0 ? 0.5 : x / SIZE)), 1);
    const left = at(out, 0, 0);
    expect(Number.isFinite(left.x)).toBe(true);
    // The wrap is what makes the first column's gradient read from the last column.
    const unwrapped = run(tile((x) => x / SIZE), 1);
    expect(at(unwrapped, 0, 0).x).toBeGreaterThan(0);
  });

  it('is a unit vector everywhere, whatever the strength', () => {
    for (const strength of [0.2, 1, 4]) {
      const out = run(tile((x, y) => ((x * 7 + y * 3) % 5) / 5), strength);
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const n = at(out, x, y);
          expect(Math.hypot(n.x, n.y, n.z), `${x},${y} @ ${strength}`).toBeCloseTo(1, 1);
        }
      }
    }
  });

  it('deepens the relief as the strength rises', () => {
    const gentle = run(tile((x) => x / SIZE), 0.5);
    const steep = run(tile((x) => x / SIZE), 4);
    expect(Math.abs(at(steep, 1, 0).x)).toBeGreaterThan(Math.abs(at(gentle, 1, 0).x));
  });
});

describe('ProceduralTextures: the normal map', () => {
  it('builds one for every material with relief, and none for the painted-on ones', () => {
    const textures = build();
    // Hazard chevrons and the accent stripe are paint on a flat surface; relief would be a lie.
    expect(textures.get('hazard').normal).toBeNull();
    expect(textures.get('accent').normal).toBeNull();
    for (const key of MATERIAL_KEYS) {
      const profile = textures.get(key);
      if (profile.bump > 0) expect(profile.normal, key).toBeInstanceOf(THREE.CanvasTexture);
      else expect(profile.normal, key).toBeNull();
    }
  });

  it('gives every material a bump strength, and never a negative one', () => {
    const textures = build();
    for (const key of MATERIAL_KEYS) {
      const bump = textures.get(key).bump;
      expect(Number.isFinite(bump), key).toBe(true);
      expect(bump, key).toBeGreaterThanOrEqual(0);
    }
  });

  it('cuts the mortar of brick deeper than the sheen of painted steel', () => {
    const textures = build();
    expect(textures.get('brick').bump).toBeGreaterThan(textures.get('paintedSteel').bump);
  });

  it('keeps the normal map out of sRGB, because it is a direction and not a colour', () => {
    const textures = build();
    for (const key of MATERIAL_KEYS) {
      const normal = textures.get(key).normal;
      if (normal !== null) expect(normal.colorSpace, key).toBe(THREE.NoColorSpace);
    }
  });

  it('tiles and mipmaps the normal map exactly as the colour tile', () => {
    const textures = build(4);
    for (const key of MATERIAL_KEYS) {
      const normal = textures.get(key).normal;
      if (normal === null) continue;
      expect(normal.wrapS, key).toBe(THREE.RepeatWrapping);
      expect(normal.wrapT, key).toBe(THREE.RepeatWrapping);
      expect(normal.generateMipmaps, key).toBe(true);
      expect(normal.minFilter, key).toBe(THREE.LinearMipmapLinearFilter);
      expect(normal.anisotropy, key).toBe(4);
    }
  });

  it('derives it from the colour tile rather than painting it a second time', () => {
    build();
    for (const ctx of normalContexts()) {
      expect(ctx.ops[0]?.op).toBe('drawImage');
      expect(ctx.ops.filter((o) => o.op === 'getImageData').length).toBe(1);
      expect(ctx.ops.filter((o) => o.op === 'putImageData').length).toBe(1);
    }
    expect(normalContexts().length).toBe(MATERIAL_KEYS.length - 2);
  });

  it('releases the normal map on dispose, not only the colour tile', () => {
    const textures = build();
    const released: string[] = [];
    for (const key of MATERIAL_KEYS) {
      const normal = textures.get(key).normal;
      if (normal !== null) normal.addEventListener('dispose', () => released.push(key));
    }
    textures.dispose();
    expect(released.length).toBe(MATERIAL_KEYS.length - 2);
  });
});
