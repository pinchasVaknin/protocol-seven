import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { findMap } from '../../shared/modes/ModeRegistry';
import { loadMapCollision } from '../../shared/world/MapLoader';
import type { MaterialKey } from '../../shared/world/maps/types';
import {
  buildBoxGeometry,
  buildBoxGeometryChunked,
  type AoSettings,
  type BoxSpec,
  type MesherSlice,
} from './MapMesher';

/**
 * Characterization tests for the brush mesher (C10).
 *
 * Written against the unmodified file and green on it before a line of production code moved.
 *
 * The AO bake is floating-point arithmetic against a real `CollisionWorld`, and the whole point
 * of pinning it is that every one of those floats stays where it is — so the colour buffers are
 * compared as whole arrays rather than by a tolerance, and the inline snapshots hold the bytes
 * of the shipped maps' own geometry.
 */

const IDENTITY: readonly number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1];

function box(overrides: Partial<BoxSpec> = {}): BoxSpec {
  return {
    cx: 0,
    cy: 0,
    cz: 0,
    hx: 0.5,
    hy: 0.5,
    hz: 0.5,
    basis: [...IDENTITY],
    material: 'concrete' as MaterialKey,
    uvScale: 2,
    ...overrides,
  };
}

function only(built: Map<MaterialKey, THREE.BufferGeometry>): THREE.BufferGeometry {
  expect(built.size).toBe(1);
  const geometry = [...built.values()][0];
  if (geometry === undefined) throw new Error('no geometry');
  return geometry;
}

function floats(geometry: THREE.BufferGeometry, name: string): number[] {
  return [...(geometry.getAttribute(name).array as Float32Array)].map((v) => Math.round(v * 1e6) / 1e6);
}

/** FNV-1a over the raw float32 bytes: a whole attribute as one comparable value. */
function hashAttribute(geometry: THREE.BufferGeometry, name: string): string {
  const array = geometry.getAttribute(name).array as Float32Array;
  const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
  let h = 0x811c9dc5;
  for (const byte of bytes) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

describe('buildBoxGeometry grouping', () => {
  it('produces nothing for no boxes', () => {
    expect(buildBoxGeometry([], null, 1.6).size).toBe(0);
  });

  it('merges every box of one material into one geometry', () => {
    const one = only(buildBoxGeometry([box()], null, 1.6));
    const two = only(buildBoxGeometry([box(), box({ cx: 4 })], null, 1.6));
    expect(two.getAttribute('position').count).toBe(one.getAttribute('position').count * 2);
    expect(two.getIndex()?.count).toBe((one.getIndex()?.count ?? 0) * 2);
  });

  it('keeps one geometry per material, in the order the materials were first seen', () => {
    const built = buildBoxGeometry(
      [
        box({ material: 'metal' as MaterialKey }),
        box({ material: 'concrete' as MaterialKey }),
        box({ material: 'metal' as MaterialKey, cx: 3 }),
      ],
      null,
      1.6,
    );
    expect([...built.keys()]).toEqual(['metal', 'concrete']);
  });

  it('indexes the merged geometry and gives it a bounding sphere', () => {
    const geometry = only(buildBoxGeometry([box({ cx: 5, cy: 1, cz: -2 })], null, 1.6));
    expect(geometry.getIndex()).not.toBe(null);
    expect(geometry.boundingSphere).not.toBe(null);
    expect(geometry.boundingSphere?.center.toArray().map((v) => Math.round(v * 1e5) / 1e5)).toEqual([5, 1, -2]);
    for (const name of ['position', 'normal', 'uv', 'color']) {
      expect(geometry.getAttribute(name)).toBeDefined();
    }
    expect(geometry.getAttribute('position').itemSize).toBe(3);
    expect(geometry.getAttribute('uv').itemSize).toBe(2);
  });

  it('emits six faces of two triangles each for the smallest box', () => {
    const geometry = only(buildBoxGeometry([box({ hx: 0.1, hy: 0.1, hz: 0.1 })], null, 1.6));
    // One division a side: 2 x 2 samples per face, 6 faces.
    expect(geometry.getAttribute('position').count).toBe(6 * 4);
    expect(geometry.getIndex()?.count).toBe(6 * 2 * 3);
  });
});

describe('buildBoxGeometry tessellation', () => {
  it('subdivides a face toward the target spacing', () => {
    const coarse = only(buildBoxGeometry([box({ hx: 4, hy: 4, hz: 4 })], null, 4));
    const fine = only(buildBoxGeometry([box({ hx: 4, hy: 4, hz: 4 })], null, 0.5));
    expect(fine.getAttribute('position').count).toBeGreaterThan(coarse.getAttribute('position').count);
  });

  it('caps the divisions at 24 a side however large the face is', () => {
    const huge = only(buildBoxGeometry([box({ hx: 200, hy: 200, hz: 200 })], null, 0.1));
    // 25 uniform samples plus the four inset rows, on every one of the six faces.
    expect(huge.getAttribute('position').count).toBe(6 * 29 * 29);
  });

  it('adds the two inset rows a side only on a face wider than 0.45 m', () => {
    const narrow = only(buildBoxGeometry([box({ hx: 0.2, hy: 0.2, hz: 0.2 })], null, 1.6));
    const wide = only(buildBoxGeometry([box({ hx: 0.3, hy: 0.3, hz: 0.3 })], null, 1.6));
    expect(narrow.getAttribute('position').count).toBe(6 * 2 * 2);
    // 0.6 m across clears the 0.45 threshold; the 0.09 inset fits inside 0.7 of the half-extent
    // and the 0.3 one does not, so one extra row lands at each edge.
    expect(wide.getAttribute('position').count).toBe(6 * 4 * 4);
  });

  it('drops samples that landed on top of each other', () => {
    // An inset that coincides with the uniform grid must not produce a duplicated row.
    const geometry = only(buildBoxGeometry([box({ hx: 0.5, hy: 0.5, hz: 0.5 })], null, 0.82));
    const positions = geometry.getAttribute('position');
    const seen = new Set<string>();
    for (let i = 0; i < positions.count; i++) {
      seen.add(`${positions.getX(i)},${positions.getY(i)},${positions.getZ(i)}`);
    }
    // Faces share corner positions, so the set is smaller than the count; what matters is that
    // no face repeats a sample row, which shows up as an index count that is still 6 * 2 * (n-1)^2.
    expect(seen.size).toBeGreaterThan(0);
    const perFace = positions.count / 6;
    const side = Math.sqrt(perFace);
    expect(Number.isInteger(side)).toBe(true);
    expect(geometry.getIndex()?.count).toBe(6 * (side - 1) * (side - 1) * 6);
  });

  it('pins the sample positions of a one-metre cube', () => {
    expect(floats(only(buildBoxGeometry([box()], null, 1.6)), 'position')).toMatchInlineSnapshot(`
      [
        0.5,
        -0.5,
        -0.5,
        0.5,
        -0.41,
        -0.5,
        0.5,
        -0.2,
        -0.5,
        0.5,
        0.2,
        -0.5,
        0.5,
        0.41,
        -0.5,
        0.5,
        0.5,
        -0.5,
        0.5,
        -0.5,
        -0.41,
        0.5,
        -0.41,
        -0.41,
        0.5,
        -0.2,
        -0.41,
        0.5,
        0.2,
        -0.41,
        0.5,
        0.41,
        -0.41,
        0.5,
        0.5,
        -0.41,
        0.5,
        -0.5,
        -0.2,
        0.5,
        -0.41,
        -0.2,
        0.5,
        -0.2,
        -0.2,
        0.5,
        0.2,
        -0.2,
        0.5,
        0.41,
        -0.2,
        0.5,
        0.5,
        -0.2,
        0.5,
        -0.5,
        0.2,
        0.5,
        -0.41,
        0.2,
        0.5,
        -0.2,
        0.2,
        0.5,
        0.2,
        0.2,
        0.5,
        0.41,
        0.2,
        0.5,
        0.5,
        0.2,
        0.5,
        -0.5,
        0.41,
        0.5,
        -0.41,
        0.41,
        0.5,
        -0.2,
        0.41,
        0.5,
        0.2,
        0.41,
        0.5,
        0.41,
        0.41,
        0.5,
        0.5,
        0.41,
        0.5,
        -0.5,
        0.5,
        0.5,
        -0.41,
        0.5,
        0.5,
        -0.2,
        0.5,
        0.5,
        0.2,
        0.5,
        0.5,
        0.41,
        0.5,
        0.5,
        0.5,
        0.5,
        -0.5,
        -0.5,
        -0.5,
        -0.5,
        -0.5,
        -0.41,
        -0.5,
        -0.5,
        -0.2,
        -0.5,
        -0.5,
        0.2,
        -0.5,
        -0.5,
        0.41,
        -0.5,
        -0.5,
        0.5,
        -0.5,
        -0.41,
        -0.5,
        -0.5,
        -0.41,
        -0.41,
        -0.5,
        -0.41,
        -0.2,
        -0.5,
        -0.41,
        0.2,
        -0.5,
        -0.41,
        0.41,
        -0.5,
        -0.41,
        0.5,
        -0.5,
        -0.2,
        -0.5,
        -0.5,
        -0.2,
        -0.41,
        -0.5,
        -0.2,
        -0.2,
        -0.5,
        -0.2,
        0.2,
        -0.5,
        -0.2,
        0.41,
        -0.5,
        -0.2,
        0.5,
        -0.5,
        0.2,
        -0.5,
        -0.5,
        0.2,
        -0.41,
        -0.5,
        0.2,
        -0.2,
        -0.5,
        0.2,
        0.2,
        -0.5,
        0.2,
        0.41,
        -0.5,
        0.2,
        0.5,
        -0.5,
        0.41,
        -0.5,
        -0.5,
        0.41,
        -0.41,
        -0.5,
        0.41,
        -0.2,
        -0.5,
        0.41,
        0.2,
        -0.5,
        0.41,
        0.41,
        -0.5,
        0.41,
        0.5,
        -0.5,
        0.5,
        -0.5,
        -0.5,
        0.5,
        -0.41,
        -0.5,
        0.5,
        -0.2,
        -0.5,
        0.5,
        0.2,
        -0.5,
        0.5,
        0.41,
        -0.5,
        0.5,
        0.5,
        -0.5,
        0.5,
        -0.5,
        -0.5,
        0.5,
        -0.41,
        -0.5,
        0.5,
        -0.2,
        -0.5,
        0.5,
        0.2,
        -0.5,
        0.5,
        0.41,
        -0.5,
        0.5,
        0.5,
        -0.41,
        0.5,
        -0.5,
        -0.41,
        0.5,
        -0.41,
        -0.41,
        0.5,
        -0.2,
        -0.41,
        0.5,
        0.2,
        -0.41,
        0.5,
        0.41,
        -0.41,
        0.5,
        0.5,
        -0.2,
        0.5,
        -0.5,
        -0.2,
        0.5,
        -0.41,
        -0.2,
        0.5,
        -0.2,
        -0.2,
        0.5,
        0.2,
        -0.2,
        0.5,
        0.41,
        -0.2,
        0.5,
        0.5,
        0.2,
        0.5,
        -0.5,
        0.2,
        0.5,
        -0.41,
        0.2,
        0.5,
        -0.2,
        0.2,
        0.5,
        0.2,
        0.2,
        0.5,
        0.41,
        0.2,
        0.5,
        0.5,
        0.41,
        0.5,
        -0.5,
        0.41,
        0.5,
        -0.41,
        0.41,
        0.5,
        -0.2,
        0.41,
        0.5,
        0.2,
        0.41,
        0.5,
        0.41,
        0.41,
        0.5,
        0.5,
        0.5,
        0.5,
        -0.5,
        0.5,
        0.5,
        -0.41,
        0.5,
        0.5,
        -0.2,
        0.5,
        0.5,
        0.2,
        0.5,
        0.5,
        0.41,
        0.5,
        0.5,
        0.5,
        -0.5,
        -0.5,
        -0.5,
        -0.41,
        -0.5,
        -0.5,
        -0.2,
        -0.5,
        -0.5,
        0.2,
        -0.5,
        -0.5,
        0.41,
        -0.5,
        -0.5,
        0.5,
        -0.5,
        -0.5,
        -0.5,
        -0.5,
        -0.41,
        -0.41,
        -0.5,
        -0.41,
        -0.2,
        -0.5,
        -0.41,
        0.2,
        -0.5,
        -0.41,
        0.41,
        -0.5,
        -0.41,
        0.5,
        -0.5,
        -0.41,
        -0.5,
        -0.5,
        -0.2,
        -0.41,
        -0.5,
        -0.2,
        -0.2,
        -0.5,
        -0.2,
        0.2,
        -0.5,
        -0.2,
        0.41,
        -0.5,
        -0.2,
        0.5,
        -0.5,
        -0.2,
        -0.5,
        -0.5,
        0.2,
        -0.41,
        -0.5,
        0.2,
        -0.2,
        -0.5,
        0.2,
        0.2,
        -0.5,
        0.2,
        0.41,
        -0.5,
        0.2,
        0.5,
        -0.5,
        0.2,
        -0.5,
        -0.5,
        0.41,
        -0.41,
        -0.5,
        0.41,
        -0.2,
        -0.5,
        0.41,
        0.2,
        -0.5,
        0.41,
        0.41,
        -0.5,
        0.41,
        0.5,
        -0.5,
        0.41,
        -0.5,
        -0.5,
        0.5,
        -0.41,
        -0.5,
        0.5,
        -0.2,
        -0.5,
        0.5,
        0.2,
        -0.5,
        0.5,
        0.41,
        -0.5,
        0.5,
        0.5,
        -0.5,
        0.5,
        -0.5,
        -0.5,
        0.5,
        -0.41,
        -0.5,
        0.5,
        -0.2,
        -0.5,
        0.5,
        0.2,
        -0.5,
        0.5,
        0.41,
        -0.5,
        0.5,
        0.5,
        -0.5,
        0.5,
        -0.5,
        -0.41,
        0.5,
        -0.41,
        -0.41,
        0.5,
        -0.2,
        -0.41,
        0.5,
        0.2,
        -0.41,
        0.5,
        0.41,
        -0.41,
        0.5,
        0.5,
        -0.41,
        0.5,
        -0.5,
        -0.2,
        0.5,
        -0.41,
        -0.2,
        0.5,
        -0.2,
        -0.2,
        0.5,
        0.2,
        -0.2,
        0.5,
        0.41,
        -0.2,
        0.5,
        0.5,
        -0.2,
        0.5,
        -0.5,
        0.2,
        0.5,
        -0.41,
        0.2,
        0.5,
        -0.2,
        0.2,
        0.5,
        0.2,
        0.2,
        0.5,
        0.41,
        0.2,
        0.5,
        0.5,
        0.2,
        0.5,
        -0.5,
        0.41,
        0.5,
        -0.41,
        0.41,
        0.5,
        -0.2,
        0.41,
        0.5,
        0.2,
        0.41,
        0.5,
        0.41,
        0.41,
        0.5,
        0.5,
        0.41,
        0.5,
        -0.5,
        0.5,
        0.5,
        -0.41,
        0.5,
        0.5,
        -0.2,
        0.5,
        0.5,
        0.2,
        0.5,
        0.5,
        0.41,
        0.5,
        0.5,
        0.5,
        0.5,
        0.5,
        -0.5,
        -0.5,
        -0.5,
        -0.5,
        -0.41,
        -0.5,
        -0.5,
        -0.2,
        -0.5,
        -0.5,
        0.2,
        -0.5,
        -0.5,
        0.41,
        -0.5,
        -0.5,
        0.5,
        -0.5,
        -0.41,
        -0.5,
        -0.5,
        -0.41,
        -0.41,
        -0.5,
        -0.41,
        -0.2,
        -0.5,
        -0.41,
        0.2,
        -0.5,
        -0.41,
        0.41,
        -0.5,
        -0.41,
        0.5,
        -0.5,
        -0.2,
        -0.5,
        -0.5,
        -0.2,
        -0.41,
        -0.5,
        -0.2,
        -0.2,
        -0.5,
        -0.2,
        0.2,
        -0.5,
        -0.2,
        0.41,
        -0.5,
        -0.2,
        0.5,
        -0.5,
        0.2,
        -0.5,
        -0.5,
        0.2,
        -0.41,
        -0.5,
        0.2,
        -0.2,
        -0.5,
        0.2,
        0.2,
        -0.5,
        0.2,
        0.41,
        -0.5,
        0.2,
        0.5,
        -0.5,
        0.41,
        -0.5,
        -0.5,
        0.41,
        -0.41,
        -0.5,
        0.41,
        -0.2,
        -0.5,
        0.41,
        0.2,
        -0.5,
        0.41,
        0.41,
        -0.5,
        0.41,
        0.5,
        -0.5,
        0.5,
        -0.5,
        -0.5,
        0.5,
        -0.41,
        -0.5,
        0.5,
        -0.2,
        -0.5,
        0.5,
        0.2,
        -0.5,
        0.5,
        0.41,
        -0.5,
        0.5,
        0.5,
        -0.5,
      ]
    `);
  });
});

describe('buildBoxGeometry world-projected UVs', () => {
  it('is continuous across two brushes that share a face', () => {
    const left = box({ cx: -1, hx: 1, hy: 1, hz: 1, uvScale: 2 });
    const right = box({ cx: 1, hx: 1, hy: 1, hz: 1, uvScale: 2 });
    const merged = only(buildBoxGeometry([left, right], null, 1.6));
    const uv = merged.getAttribute('uv');
    const position = merged.getAttribute('position');
    // Every vertex's UV is its own world position on the face axes over the scale, so two
    // vertices at the same world point carry the same UV whichever brush emitted them.
    const byPoint = new Map<string, string>();
    let shared = 0;
    for (let i = 0; i < position.count; i++) {
      const key = `${position.getX(i).toFixed(4)},${position.getY(i).toFixed(4)},${position.getZ(i).toFixed(4)}`;
      const value = `${uv.getX(i).toFixed(4)},${uv.getY(i).toFixed(4)}`;
      const previous = byPoint.get(key);
      if (previous !== undefined && previous === value) shared++;
      byPoint.set(key, value);
    }
    expect(shared).toBeGreaterThan(0);
  });

  it('divides the projection by the brush\'s own uv scale', () => {
    const at2 = only(buildBoxGeometry([box({ cx: 4, uvScale: 2 })], null, 1.6)).getAttribute('uv');
    const at4 = only(buildBoxGeometry([box({ cx: 4, uvScale: 4 })], null, 1.6)).getAttribute('uv');
    for (let i = 0; i < at2.count; i++) {
      expect(at4.getX(i) * 2).toBeCloseTo(at2.getX(i), 5);
      expect(at4.getY(i) * 2).toBeCloseTo(at2.getY(i), 5);
    }
  });

  it('follows the brush basis rather than the world axes', () => {
    const c = Math.cos(Math.PI / 4);
    const turned = box({ basis: [c, 0, -c, 0, 1, 0, c, 0, c], hx: 1, hy: 1, hz: 1 });
    const normals = only(buildBoxGeometry([turned], null, 1.6)).getAttribute('normal');
    const seen = new Set<string>();
    for (let i = 0; i < normals.count; i++) {
      seen.add(`${normals.getX(i).toFixed(3)},${normals.getY(i).toFixed(3)},${normals.getZ(i).toFixed(3)}`);
    }
    expect([...seen].sort()).toMatchInlineSnapshot(`
      [
        "-0.707,0.000,-0.707",
        "-0.707,0.000,0.707",
        "0.000,-1.000,0.000",
        "0.000,1.000,0.000",
        "0.707,0.000,-0.707",
        "0.707,0.000,0.707",
      ]
    `);
  });
});

describe('buildBoxGeometry shading without a collision world', () => {
  it('darkens the bottom of a prop and leaves its top alone', () => {
    const geometry = only(buildBoxGeometry([box({ cy: 1, hy: 1 })], null, 0.6));
    const color = geometry.getAttribute('color');
    const position = geometry.getAttribute('position');
    let lowest = Infinity;
    let highest = -Infinity;
    let lowShade = 0;
    let highShade = 0;
    for (let i = 0; i < position.count; i++) {
      const y = position.getY(i);
      if (y < lowest) { lowest = y; lowShade = color.getX(i); }
      if (y > highest) { highest = y; highShade = color.getX(i); }
    }
    expect(lowShade).toBeCloseTo(0.55, 6);
    expect(highShade).toBeCloseTo(1, 6);
    expect(lowShade).toBeLessThan(highShade);
  });

  it('writes the same shade into all three channels', () => {
    const color = only(buildBoxGeometry([box({ cy: 1, hy: 1 })], null, 0.6)).getAttribute('color');
    for (let i = 0; i < color.count; i++) {
      expect(color.getY(i)).toBe(color.getX(i));
      expect(color.getZ(i)).toBe(color.getX(i));
    }
  });

  it('saturates to white over the top five-eighths of the box', () => {
    const geometry = only(buildBoxGeometry([box({ cy: 4, hy: 4 })], null, 1.6));
    const color = geometry.getAttribute('color');
    const position = geometry.getAttribute('position');
    for (let i = 0; i < position.count; i++) {
      const t = (position.getY(i) - 0) / 8;
      if (t * 1.6 >= 1) expect(color.getX(i)).toBeCloseTo(1, 6);
    }
  });

  it('leaves a flat box at full brightness rather than dividing by zero', () => {
    const color = only(buildBoxGeometry([box({ hy: 0 })], null, 1.6)).getAttribute('color');
    for (let i = 0; i < color.count; i++) expect(Number.isFinite(color.getX(i))).toBe(true);
  });
});

describe('buildBoxGeometry ambient occlusion', () => {
  const world = loadMapCollision(findMap('mp_foundry').def).collision;
  const pillar = box({ cx: 0, cy: 1, cz: 0, hx: 1.5, hy: 1, hz: 1.5 });

  it('bakes a shade per vertex into the colour buffer', () => {
    const color = only(buildBoxGeometry([pillar], world, 1.6)).getAttribute('color');
    const shades = new Set<number>();
    for (let i = 0; i < color.count; i++) shades.add(Math.round(color.getX(i) * 1e6));
    expect(shades.size).toBeGreaterThan(1);
  });

  it('never goes below the floor or above full brightness', () => {
    const ao: AoSettings = { distance: 2.2, samples: 6, floor: 0.32, bias: 0.02 };
    const color = only(buildBoxGeometry([pillar], world, 1.6, ao)).getAttribute('color');
    for (let i = 0; i < color.count; i++) {
      expect(color.getX(i)).toBeGreaterThanOrEqual(ao.floor - 1e-6);
      expect(color.getX(i)).toBeLessThanOrEqual(1 + 1e-6);
    }
  });

  it('honours the floor it is given', () => {
    const dark = only(buildBoxGeometry([pillar], world, 1.6, { distance: 4, samples: 16, floor: 0, bias: 0.02 }));
    const light = only(buildBoxGeometry([pillar], world, 1.6, { distance: 4, samples: 16, floor: 0.8, bias: 0.02 }));
    const darkColor = dark.getAttribute('color');
    const lightColor = light.getAttribute('color');
    for (let i = 0; i < darkColor.count; i++) {
      expect(lightColor.getX(i)).toBeGreaterThanOrEqual(darkColor.getX(i) - 1e-6);
      expect(lightColor.getX(i)).toBeGreaterThanOrEqual(0.8 - 1e-6);
    }
  });

  it('caps the sample count at the bundle it generated', () => {
    const asked = only(buildBoxGeometry([pillar], world, 1.6, { distance: 2.2, samples: 999, floor: 0.32, bias: 0.02 }));
    const capped = only(buildBoxGeometry([pillar], world, 1.6, { distance: 2.2, samples: 16, floor: 0.32, bias: 0.02 }));
    expect(floats(asked, 'color')).toEqual(floats(capped, 'color'));
  });

  it('takes at least one sample however few it is asked for', () => {
    const none = only(buildBoxGeometry([pillar], world, 1.6, { distance: 2.2, samples: 0, floor: 0.32, bias: 0.02 }));
    const one = only(buildBoxGeometry([pillar], world, 1.6, { distance: 2.2, samples: 1, floor: 0.32, bias: 0.02 }));
    expect(floats(none, 'color')).toEqual(floats(one, 'color'));
  });

  it('bakes the same ray bundle on every load', () => {
    const a = only(buildBoxGeometry([pillar], world, 1.6));
    const b = only(buildBoxGeometry([pillar], world, 1.6));
    expect(hashAttribute(a, 'color')).toBe(hashAttribute(b, 'color'));
  });

  it('pins the bake against each shipped map, bit for bit', () => {
    const rows = ['mp_foundry', 'mp_dunes', 'mp_depot', 'mp_testbed'].map((id) => {
      const collision = loadMapCollision(findMap(id).def).collision;
      const geometry = only(buildBoxGeometry([pillar], collision, 1.6));
      return `${id} ${hashAttribute(geometry, 'color')} ${hashAttribute(geometry, 'position')} ${hashAttribute(geometry, 'normal')} ${hashAttribute(geometry, 'uv')}`;
    });
    expect(rows).toMatchInlineSnapshot(`
      [
        "mp_foundry dad1f81f ac6e361d 4ba15975 c8e35f45",
        "mp_dunes 5a59314a ac6e361d 4ba15975 c8e35f45",
        "mp_depot 97582fde ac6e361d 4ba15975 c8e35f45",
        "mp_testbed 79990ca0 ac6e361d 4ba15975 c8e35f45",
      ]
    `);
  });

  it('pins the bake at a second settings bundle', () => {
    const geometry = only(buildBoxGeometry([pillar], world, 1.6, { distance: 4, samples: 16, floor: 0.1, bias: 0.05 }));
    expect(hashAttribute(geometry, 'color')).toMatchInlineSnapshot(`"c9e328ec"`);
  });
});

/**
 * The chunked build (2026-12-20).
 *
 * The point of it is a frame that does not stall, and the thing that could go wrong is the
 * geometry changing on the way to that -- so the bit-for-bit snapshots above are the real
 * guard, and they run through this path, because `buildBoxGeometry` now drains it. What is
 * left to pin here is the division itself: how often it stops, that it stops only where it
 * has work to report, and that stopping it early leaves nothing behind.
 */
describe('buildBoxGeometryChunked', () => {
  const world = loadMapCollision(findMap('mp_foundry').def).collision;

  /** Every slice, and the geometries the generator returned. */
  function drain(
    boxes: readonly BoxSpec[],
    collision: typeof world | null,
    spacing = 1.6,
  ): { slices: MesherSlice[]; built: Map<MaterialKey, THREE.BufferGeometry> } {
    const steps = buildBoxGeometryChunked(boxes, collision, spacing);
    const slices: MesherSlice[] = [];
    for (;;) {
      const step = steps.next();
      if (step.done === true) return { slices, built: step.value };
      slices.push(step.value);
    }
  }

  it('builds exactly what the one-call form builds', () => {
    const boxes = [box(), box({ cx: 3 }), box({ cx: 6, material: 'metal' as MaterialKey })];
    const whole = buildBoxGeometry(boxes, world, 1.6);
    const { built } = drain(boxes, world);
    expect([...built.keys()].sort()).toEqual([...whole.keys()].sort());
    for (const [key, geometry] of built) {
      const same = whole.get(key);
      if (same === undefined) throw new Error(`missing ${key}`);
      for (const name of ['position', 'normal', 'uv', 'color']) {
        expect(hashAttribute(geometry, name)).toBe(hashAttribute(same, name));
      }
      expect(geometry.getIndex()?.array).toEqual(same.getIndex()?.array);
    }
  });

  it('shades every vertex it says it has to, and no more', () => {
    const { slices, built } = drain([box(), box({ cx: 3 })], world);
    const bakes = slices.filter((s) => s.phase === 'bake');
    const last = bakes[bakes.length - 1];
    if (last === undefined) throw new Error('no bake slice');
    let vertices = 0;
    for (const geometry of built.values()) vertices += geometry.getAttribute('position').count;
    expect(last.total).toBe(vertices);
    expect(last.done).toBe(vertices);
  });

  it('never shades more than one slice between two suspensions', () => {
    const { slices } = drain([box({ hx: 6, hy: 6, hz: 6 })], world, 1.4);
    const bakes = slices.filter((s) => s.phase === 'bake');
    expect(bakes.length).toBeGreaterThan(1);
    let previous = 0;
    for (const slice of bakes) {
      expect(slice.done - previous).toBeGreaterThan(0);
      expect(slice.done - previous).toBeLessThanOrEqual(128);
      previous = slice.done;
    }
  });

  it('suspends once for a group small enough to shade in one slice', () => {
    const { slices, built } = drain([box({ hx: 0.2, hy: 0.2, hz: 0.2 })], world);
    const vertices = [...built.values()][0]?.getAttribute('position').count ?? 0;
    expect(vertices).toBeLessThanOrEqual(128);
    expect(slices.filter((s) => s.phase === 'bake')).toHaveLength(1);
  });

  it('stops for the emit too, once a group is large enough to need it', () => {
    // No world: the bake is skipped, so every slice this reports is an emit slice.
    const { slices } = drain([box({ hx: 20, hy: 20, hz: 20 }), box({ cx: 60, hx: 20, hy: 20, hz: 20 })], null, 1.4);
    expect(slices.filter((s) => s.phase === 'emit').length).toBeGreaterThanOrEqual(2);
    expect(slices.filter((s) => s.phase === 'bake')).toHaveLength(0);
  });

  it('does not stop at all for a build with nothing in it', () => {
    const { slices, built } = drain([], world);
    expect(slices).toHaveLength(0);
    expect(built.size).toBe(0);
  });

  it('stops where it is told, and hands back nothing when it does', () => {
    const steps = buildBoxGeometryChunked([box({ hx: 6, hy: 6, hz: 6 })], world, 1.4);
    expect(steps.next().done).toBe(false);
    expect(steps.next().done).toBe(false);
    const stopped = steps.return(new Map());
    if (stopped.done !== true) throw new Error('return did not stop the build');
    expect(stopped.value.size).toBe(0);
    // Nothing has reached the GPU: the half-built map is plain arrays, and they are gone.
    expect(steps.next().done).toBe(true);
  });

  it('skips the bake entirely when there is no world, as the prop path asks', () => {
    const { slices, built } = drain([box(), box({ cx: 3 })], null);
    expect(slices.every((s) => s.phase === 'emit')).toBe(true);
    const geometry = [...built.values()][0];
    if (geometry === undefined) throw new Error('no geometry');
    // The vertical gradient, not the ray-marched bake: the bottom is darker than the top.
    const color = geometry.getAttribute('color');
    const position = geometry.getAttribute('position');
    let lowest = 0;
    let highest = 0;
    for (let i = 1; i < position.count; i++) {
      if (position.getY(i) < position.getY(lowest)) lowest = i;
      if (position.getY(i) > position.getY(highest)) highest = i;
    }
    expect(color.getX(lowest)).toBeLessThan(color.getX(highest));
  });
});
