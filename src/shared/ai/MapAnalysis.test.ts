import { describe, expect, it } from 'vitest';
import { installClock } from '../core/Clock';
import { simCos } from '../core/SimMath';
import { ColliderSet } from '../world/ColliderSet';
import { CollisionWorld } from '../world/CollisionWorld';
import { bakeNavmesh } from '../world/NavBake';
import type { NavGrid } from '../world/NavGrid';
import { DEFAULT_MOVEMENT_CONFIG } from '../player/MovementConfig';
import { Pathfinder } from './Pathing';
import { Perception } from './Perception';
import type { CoverSink } from './Cover';
import { MapAnalysis } from './MapAnalysis';
import type { BakedExposure } from './BakedExposure';

/**
 * What a bot team works out about a map on its own (bot AI plan, S5c-A) — pinned.
 *
 * Two numbers per navmesh cell and nothing that reads them yet: how exposed a place is to the
 * positions bots patrol from, and how much of the map's traffic goes through it. Both are
 * bucketed to two metres, because a value per half-metre cell is noise and sixteen times the
 * rays.
 *
 * The three properties worth pinning are not the numbers themselves — those belong to the map —
 * but that the work is **reproducible**: one seed gives one answer, the answer does not depend
 * on how the work was sliced across ticks, and an empty map finishes rather than hangs.
 */

// The bake times itself, so it needs a clock; nothing here reads the number.
let fakeNow = 0;
installClock({ nowMs: () => fakeNow++ });

const BOUNDS = { min: { x: -2, y: -4, z: -2 }, max: { x: 26, y: 8, z: 26 } };

function bakeOptions(mantle = false) {
  const m = DEFAULT_MOVEMENT_CONFIG;
  return {
    cellSize: 0.5,
    capsuleRadius: m.capsuleRadius,
    standHeight: m.standHeight,
    stepHeight: m.stepHeight,
    maxDrop: m.groundSnapDist,
    mantleHeight: mantle ? m.mantleMaxHeight : 0,
    dropHeight: 0,
    minGroundY: 0.7,
    seeds: mantle ? [{ x: 6, y: 0.2, z: 6 }, { x: 12, y: 3.4, z: 12 }] : [{ x: 6, y: 0.2, z: 6 }],
    layers: mantle ? 2 : 1,
    // The hand-built graph: these fixtures pin what a cell centre sees, not what a body does.
    asBody: false,
  };
}

/** A floor from (0,0) to (24,24), plus whatever the test puts on it. */
function world(...boxes: ReadonlyArray<readonly [number, number, number, number, number, number]>) {
  const set = new ColliderSet(boxes.length + 2);
  set.add({ x: 12, y: -0.5, z: 12 }, { x: 48, y: 1, z: 48 }, 0, 0, 0, 'floor');
  for (const [x, y, z, sx, sy, sz] of boxes) {
    set.add({ x, y, z }, { x: sx, y: sy, z: sz }, 0, 0, 0, 'concrete');
  }
  return new CollisionWorld(set, BOUNDS, 4);
}

/** A sink that takes what it is given and remembers it, for the scan's own tests. */
interface Taken {
  x: number;
  y: number;
  z: number;
  yaw: number;
  height: 'low' | 'high';
  cell: number;
}

function sink(limit = 1000): CoverSink & { readonly taken: Taken[] } {
  const taken: Taken[] = [];
  return {
    taken,
    get derived() {
      return taken.length;
    },
    add(x, y, z, yaw, height, cell) {
      if (taken.length >= limit) return false;
      taken.push({ x, y, z, yaw, height, cell });
      return true;
    },
  };
}

/** The analysis over one world, with `observers` as the places bots look from. */
function analysisOver(
  collision: CollisionWorld,
  nav: NavGrid,
  observers: Int32Array,
  seed = 7,
  cover: CoverSink = sink(),
  baked: BakedExposure | null = null,
): MapAnalysis {
  const m = DEFAULT_MOVEMENT_CONFIG;
  return new MapAnalysis(
    nav,
    new Perception(collision),
    observers,
    () => new Pathfinder(nav, m.stepHeight, m.groundSnapDist),
    seed,
    cover,
    false,
    baked,
  );
}

/** Run to completion in slices of `budget`, and say how many slices it took. */
function run(analysis: MapAnalysis, budget = 600): number {
  for (let i = 1; i <= 20000; i++) {
    if (analysis.step(budget)) return i;
  }
  throw new Error('analysis never finished');
}

/** The walkable cell nearest `(x, z)` on the ground layer. */
function cellAt(nav: NavGrid, x: number, z: number): number {
  const cell = nav.cellAtY(x, 0.2, z);
  if (cell < 0) throw new Error(`no cell at ${x},${z}`);
  return cell;
}

describe('how exposed a place is', () => {
  it('is lower behind a wall than out in the open', () => {
    // One observer in the middle of the floor, a wall across x = 12 with the far side hidden.
    const collision = world([12, 1.5, 12, 0.6, 3, 16]);
    const nav = bakeNavmesh(collision, BOUNDS, bakeOptions());
    const observer = cellAt(nav, 6, 12);
    const analysis = analysisOver(collision, nav, Int32Array.of(observer));
    run(analysis);
    expect(analysis.ready).toBe(true);
    const open = analysis.exposure[cellAt(nav, 8, 12)] ?? -1;
    const hidden = analysis.exposure[cellAt(nav, 18, 12)] ?? -1;
    expect(open).toBeGreaterThan(hidden);
    expect(open).toBeGreaterThan(0.5);
    expect(hidden).toBe(0);
  });

  it('is zero everywhere on a map nobody patrols, and still finishes', () => {
    const collision = world();
    const nav = bakeNavmesh(collision, BOUNDS, bakeOptions());
    const analysis = analysisOver(collision, nav, new Int32Array(0));
    expect(run(analysis)).toBeLessThan(20000);
    expect(analysis.ready).toBe(true);
    for (let i = 0; i < nav.cellCount; i++) {
      expect(analysis.exposure[i], `cell ${i}`).toBe(0);
      expect(analysis.traffic[i], `cell ${i}`).toBe(0);
    }
  });

  it('gives every walkable cell of a bucket the same value', () => {
    const collision = world([12, 1.5, 12, 0.6, 3, 16]);
    const nav = bakeNavmesh(collision, BOUNDS, bakeOptions());
    const analysis = analysisOver(collision, nav, Int32Array.of(cellAt(nav, 6, 12)));
    run(analysis);
    // Two cells a quarter of a metre apart are the same two-metre bucket.
    expect(analysis.exposure[cellAt(nav, 8.25, 12)]).toBe(analysis.exposure[cellAt(nav, 8.75, 12)]);
  });
});

describe('how much traffic goes through a place', () => {
  it('finds the doorway between two rooms', () => {
    // A wall across z = 12 with one gap at x = 12: everything crossing the map goes through it
    // and nothing inside a room does. The gap is two metres, which is one bucket — a bot's
    // capsule is 0.8 m across, so a literal one-cell doorway bakes as no doorway at all. The
    // gap sits inside one bucket on purpose: straddling a boundary splits its traffic in two.
    const collision = world([6.5, 1.5, 12, 11.4, 3, 0.6], [18.7, 1.5, 12, 9.8, 3, 0.6]);
    const nav = bakeNavmesh(collision, BOUNDS, bakeOptions());
    const observers = Int32Array.of(
      cellAt(nav, 4, 4),
      cellAt(nav, 12, 5),
      cellAt(nav, 20, 4),
      cellAt(nav, 4, 20),
      cellAt(nav, 12, 19),
      cellAt(nav, 20, 20),
    );
    const analysis = analysisOver(collision, nav, observers);
    run(analysis);
    const door = analysis.traffic[cellAt(nav, 13, 12)] ?? -1;
    const room = analysis.traffic[cellAt(nav, 4, 4)] ?? -1;
    expect(door).toBeGreaterThan(0.4);
    expect(room).toBeLessThan(door);
    expect(analysis.report().topTraffic).toBeGreaterThan(0.4);
  });
});

describe('the work, however it is sliced', () => {
  function twoRooms() {
    const collision = world([6, 1.5, 12, 10.4, 3, 0.6], [18.4, 1.5, 12, 10.4, 3, 0.6]);
    const nav = bakeNavmesh(collision, BOUNDS, bakeOptions());
    const observers = Int32Array.of(cellAt(nav, 4, 4), cellAt(nav, 20, 20), cellAt(nav, 12, 5));
    return { collision, nav, observers };
  }

  it('is the same from one seed, twice', () => {
    const a = twoRooms();
    const first = analysisOver(a.collision, a.nav, a.observers, 99);
    const second = analysisOver(a.collision, a.nav, a.observers, 99);
    run(first);
    run(second);
    expect(Array.from(second.exposure)).toEqual(Array.from(first.exposure));
    expect(Array.from(second.traffic)).toEqual(Array.from(first.traffic));
  });

  it('is the same in slices of fifty as in slices of five thousand', () => {
    const a = twoRooms();
    const small = analysisOver(a.collision, a.nav, a.observers, 99);
    const large = analysisOver(a.collision, a.nav, a.observers, 99);
    const smallSlices = run(small, 50);
    const largeSlices = run(large, 5000);
    expect(smallSlices).toBeGreaterThan(largeSlices);
    expect(Array.from(small.exposure)).toEqual(Array.from(large.exposure));
    expect(Array.from(small.traffic)).toEqual(Array.from(large.traffic));
  });

  it('answers nothing until it is ready', () => {
    const a = twoRooms();
    const analysis = analysisOver(a.collision, a.nav, a.observers, 99);
    expect(analysis.ready).toBe(false);
    expect(analysis.step(1)).toBe(false);
    expect(analysis.ready).toBe(false);
  });
});

describe('two floors', () => {
  it('keeps a bucket on one layer', () => {
    // A platform at y = 3 over the open floor: the cells under it and the cells on it share a
    // column, and a bucket that mixed them would hand the roof the floor's exposure.
    const collision = world([12, 3, 12, 8, 0.4, 8]);
    const nav = bakeNavmesh(collision, BOUNDS, bakeOptions(true));
    const ground = cellAt(nav, 12, 12);
    const roof = nav.cellAtY(12, 3.4, 12);
    expect(roof).toBeGreaterThanOrEqual(0);
    expect(nav.layerOf(roof)).not.toBe(nav.layerOf(ground));
    const analysis = analysisOver(collision, nav, Int32Array.of(roof));
    run(analysis);
    // One observer, standing on the platform: it sees the platform and not the floor below,
    // which is only possible if the column's two layers are two buckets.
    expect(analysis.exposure[roof]).toBe(1);
    expect(analysis.exposure[ground]).toBe(0);
  });
});

describe('the cover it derives from the walls (bot AI plan, S5c-B)', () => {
  /** Scan a world to completion and hand back what the sink took. */
  function scan(
    boxes: ReadonlyArray<readonly [number, number, number, number, number, number]>,
    limit = 1000,
    budget = 600,
  ) {
    const collision = world(...boxes);
    const nav = bakeNavmesh(collision, BOUNDS, bakeOptions());
    const into = sink(limit);
    const analysis = analysisOver(collision, nav, Int32Array.of(cellAt(nav, 4, 4)), 7, into);
    run(analysis, budget);
    return { nav, taken: into.taken };
  }

  it('finds high cover on both sides of a plain wall', () => {
    const { taken } = scan([[12, 1.5, 12, 16, 3, 0.6]]);
    const near = taken.filter((t) => Math.abs(t.z - 11.3) < 0.9 && t.height === 'high');
    const far = taken.filter((t) => Math.abs(t.z - 12.7) < 0.9 && t.height === 'high');
    expect(near.length).toBeGreaterThan(0);
    expect(far.length).toBeGreaterThan(0);
    // The yaw points at the wall, which is what `scoreAgainstThreat` reads as "protects from".
    for (const t of near) expect(simCos(t.yaw)).toBeLessThan(0);
    for (const t of far) expect(simCos(t.yaw)).toBeGreaterThan(0);
  });

  it('calls a waist-high ledge low cover', () => {
    const { taken } = scan([[12, 0.5, 12, 16, 1, 0.6]]);
    expect(taken.length).toBeGreaterThan(0);
    expect(taken.every((t) => t.height === 'low')).toBe(true);
  });

  it('stands every slot it hands over on the navmesh', () => {
    const { nav, taken } = scan([[12, 1.5, 12, 16, 3, 0.6]]);
    expect(taken.length).toBeGreaterThan(0);
    for (const t of taken) {
      expect(nav.isWalkable(t.cell), `cell ${t.cell}`).toBe(true);
      // The point, not the centre (2026-12-13): a slot stands where a body fits in the cell,
      // which is its centre unless the bake had to move off it.
      expect(nav.pointX(t.cell)).toBe(t.x);
      expect(nav.pointZ(t.cell)).toBe(t.z);
    }
  });

  it('stops asking once the sink is full', () => {
    const { taken } = scan([[12, 1.5, 12, 16, 3, 0.6]], 3);
    expect(taken.length).toBe(3);
  });

  it('finds the same cover however the work is sliced', () => {
    const small = scan([[12, 1.5, 12, 16, 3, 0.6]], 1000, 40);
    const large = scan([[12, 1.5, 12, 16, 3, 0.6]], 1000, 5000);
    expect(small.taken).toEqual(large.taken);
  });

  it('finds nothing in an empty room', () => {
    const { taken } = scan([]);
    expect(taken).toEqual([]);
  });
});

describe('exposure handed over ready-made (baked ahead of time)', () => {
  function rooms() {
    const collision = world([6, 1.5, 12, 10.4, 3, 0.6], [18.4, 1.5, 12, 10.4, 3, 0.6]);
    const nav = bakeNavmesh(collision, BOUNDS, bakeOptions());
    const observers = Int32Array.of(cellAt(nav, 4, 4), cellAt(nav, 20, 20), cellAt(nav, 12, 5));
    return { collision, nav, observers };
  }

  function live(r: ReturnType<typeof rooms>): MapAnalysis {
    const analysis = analysisOver(r.collision, r.nav, r.observers, 99);
    run(analysis);
    return analysis;
  }

  it('hands back the numbers it worked out, as counts of observers', () => {
    const r = rooms();
    const baked = live(r).bakedExposure();
    expect(baked.observers).toBe(3);
    expect(baked.counts.length).toBeGreaterThan(0);
    expect(Math.max(...baked.counts)).toBeLessThanOrEqual(3);
    expect(Math.max(...baked.counts)).toBeGreaterThan(0);
  });

  it('ends up with exactly the exposure and the traffic it would have worked out', () => {
    const r = rooms();
    const first = live(r);
    const second = analysisOver(r.collision, r.nav, r.observers, 99, sink(), first.bakedExposure());
    run(second);
    expect(Array.from(second.exposure)).toEqual(Array.from(first.exposure));
    expect(Array.from(second.traffic)).toEqual(Array.from(first.traffic));
  });

  it('casts none of the exposure rays, and so finishes in fewer slices', () => {
    const r = rooms();
    const first = analysisOver(r.collision, r.nav, r.observers, 99);
    const firstSlices = run(first, 50);
    const second = analysisOver(r.collision, r.nav, r.observers, 99, sink(), first.bakedExposure());
    const secondSlices = run(second, 50);
    expect(second.report().rays).toBeLessThan(first.report().rays);
    expect(secondSlices).toBeLessThan(firstSlices);
  });

  it('works the pass out itself when the numbers were cut for a map of another size', () => {
    const r = rooms();
    const first = live(r);
    const good = first.bakedExposure();
    const wrong: BakedExposure = { observers: good.observers, counts: good.counts.slice(1) };
    const second = analysisOver(r.collision, r.nav, r.observers, 99, sink(), wrong);
    run(second);
    expect(second.report().rays).toBe(first.report().rays);
    expect(Array.from(second.exposure)).toEqual(Array.from(first.exposure));
  });

  it('works the pass out itself when the numbers were cut for another set of observers', () => {
    const r = rooms();
    const first = live(r);
    const wrong: BakedExposure = { observers: 7, counts: first.bakedExposure().counts };
    const second = analysisOver(r.collision, r.nav, r.observers, 99, sink(), wrong);
    run(second);
    expect(second.report().rays).toBe(first.report().rays);
    expect(Array.from(second.exposure)).toEqual(Array.from(first.exposure));
  });
});
