/**
 * The one tile of cloud every sky is drawn from.
 *
 * Built in code like every other surface here, from a fixed seed. The sky shader reads it twice
 * per pixel, which is all the clouds cost: the noise is summed once, here, and not per fragment
 * on a graphics chip that has no time to spare on the biggest map.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { Rng } from '../../shared/core/Rng';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const CLOUD_TILE_SIZE = 256;
/** Lattice corners across the tile in the broadest octave; each one after has twice as many. */
const FIRST_CELLS = 4;
const OCTAVES = 5;
const CLOUD_SEED = 0x5c10d5;

/** Painted once per page. Each sky wraps it in a texture of its own, so each can free its own. */
let pixels: Uint8Array<ArrayBuffer> | null = null;
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** A tiling, mipmapped, one-channel texture of cloud density. The caller disposes it. */
export function cloudTexture(): THREE.DataTexture {
  pixels ??= paintClouds();
  const texture = new THREE.DataTexture(pixels, CLOUD_TILE_SIZE, CLOUD_TILE_SIZE, THREE.RedFormat);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/** Octaves of wrapped value noise, stretched to fill the byte so `coverage` means a share. */
function paintClouds(): Uint8Array<ArrayBuffer> {
  const sum = new Float32Array(CLOUD_TILE_SIZE * CLOUD_TILE_SIZE);
  const rng = new Rng(CLOUD_SEED);
  let cells = FIRST_CELLS;
  let weight = 1;
  for (let octave = 0; octave < OCTAVES; octave++) {
    addOctave(sum, rng, cells, weight);
    cells *= 2;
    weight *= 0.5;
  }

  let low = Infinity;
  let high = -Infinity;
  for (const v of sum) {
    low = Math.min(low, v);
    high = Math.max(high, v);
  }
  const out = new Uint8Array(sum.length);
  for (let i = 0; i < sum.length; i++) out[i] = Math.round((((sum[i] ?? 0) - low) / (high - low)) * 255);
  return out;
}

function addOctave(sum: Float32Array, rng: Rng, cells: number, weight: number): void {
  const grid = new Float32Array(cells * cells);
  for (let i = 0; i < grid.length; i++) grid[i] = rng.float();
  const corner = (cx: number, cy: number): number => grid[(cy % cells) * cells + (cx % cells)] ?? 0;
  for (let y = 0; y < CLOUD_TILE_SIZE; y++) {
    const gy = (y / CLOUD_TILE_SIZE) * cells;
    const y0 = Math.floor(gy);
    const fy = ease(gy - y0);
    for (let x = 0; x < CLOUD_TILE_SIZE; x++) {
      const gx = (x / CLOUD_TILE_SIZE) * cells;
      const x0 = Math.floor(gx);
      const fx = ease(gx - x0);
      const top = corner(x0, y0) * (1 - fx) + corner(x0 + 1, y0) * fx;
      const bottom = corner(x0, y0 + 1) * (1 - fx) + corner(x0 + 1, y0 + 1) * fx;
      const i = y * CLOUD_TILE_SIZE + x;
      sum[i] = (sum[i] ?? 0) + (top * (1 - fy) + bottom * fy) * weight;
    }
  }
}

function ease(t: number): number {
  return t * t * (3 - 2 * t);
}
//#endregion
