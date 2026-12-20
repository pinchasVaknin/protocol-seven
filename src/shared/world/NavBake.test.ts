import { describe, expect, it } from 'vitest';
import { navBakeOptionsFor } from '../ai/BotDirector';
import { installClock } from '../core/Clock';
import { DEFAULT_MOVEMENT_CONFIG } from '../player/MovementConfig';
import { ColliderSet } from './ColliderSet';
import { CollisionWorld } from './CollisionWorld';
import { loadMapCollision } from './MapLoader';
import { bakeNavmesh, bakeNavmeshChunked, samplePatrolCells, type NavBakeSlice } from './NavBake';
import type { NavGrid } from './NavGrid';
import { DEPOT_MAP } from './maps/depot';
import { GREYBOX_MAP } from './maps/greybox';
import type { MapDef } from './maps/types';

/**
 * The navmesh bake, pinned on two real maps.
 *
 * Nothing in the game asks the bake a question directly — it runs once at load, and every bot
 * for the rest of the match reads the graph it left behind. A bake that changed by one cell
 * would surface as bots taking a different corner three minutes later, and `npm run hashrun`
 * would call it a determinism failure without saying where. This is the test that says where.
 *
 * **Why two maps.** Greybox is the single-layer case the bake was written for: one floor, no
 * mantles, no stacked columns. Depot is the only map that asks for `navClimb` and for three
 * layers, so it is the only one that exercises the climb window, the drop window and a column
 * carrying a container roof over a yard. Between them every branch of the bake runs.
 *
 * **Why a fingerprint rather than cell-by-cell assertions.** Depot bakes 53,760 nodes. The
 * `stats` are the shape of the graph and are readable on their own; the fingerprint is the
 * contents, weighted by index so that moving a value from one cell to another changes it. A
 * change that reorders the column walk, drops a link or shifts a surface by a float fails
 * here, which is the class of mistake this code is most at risk of.
 */

let fakeNow = 0;
// The bake times itself off the clock. Installed before the describe bodies bake, which vitest
// runs at collection time.
installClock({ nowMs: () => fakeNow++ });

function bake(def: MapDef): NavGrid {
  const collision = loadMapCollision(def);
  return bakeNavmesh(collision.collision, def.navBounds, navBakeOptionsFor(def, DEFAULT_MOVEMENT_CONFIG));
}

/**
 * Every value in the baked graph, as four numbers.
 *
 * Three of the sums are weighted by a function of the node index, so two cells swapping their
 * values is a different fingerprint where an unweighted sum would not notice. `height` is
 * summed raw, which pins the surface floats to their last bit.
 */
function fingerprint(nav: NavGrid): Record<string, number> {
  let links = 0;
  let climb = 0;
  let linkLayer = 0;
  let height = 0;
  for (let i = 0; i < nav.cellCount; i++) {
    links += (nav.links[i] ?? 0) * ((i % 7) + 1);
    climb += (nav.climb[i] ?? 0) * ((i % 5) + 1);
    linkLayer += nav.linkLayer[i] ?? 0;
    height += nav.height[i] ?? 0;
  }
  return { links, climb, linkLayer, height };
}

/** How many columns ended up carrying at least `atLeast` walkable surfaces. */
function columnsWithLayers(nav: NavGrid, atLeast: number): number {
  let found = 0;
  for (let column = 0; column < nav.columnCount; column++) {
    let walkable = 0;
    for (let layer = 0; layer < nav.layers; layer++) {
      if (nav.walkable[layer * nav.columnCount + column] === 1) walkable++;
    }
    if (walkable >= atLeast) found++;
  }
  return found;
}

function walkableNodes(nav: NavGrid): number {
  let walkable = 0;
  for (let i = 0; i < nav.cellCount; i++) if (nav.walkable[i] === 1) walkable++;
  return walkable;
}

describe('baking the navmesh on Greybox', () => {
  const nav = bake(GREYBOX_MAP);

  it('covers navBounds at the cell size, two layers deep', () => {
    expect([nav.dimX, nav.dimZ, nav.layers]).toEqual([104, 80, 2]);
    expect(nav.columnCount).toBe(104 * 80);
    expect(nav.cellCount).toBe(104 * 80 * 2);
    expect(nav.stats.cells).toBe(nav.cellCount);
  });

  it('finds the same graph it has always found', () => {
    expect(nav.stats.cells).toBe(16640);
    expect(nav.stats.walkable).toBe(5373);
    expect(nav.stats.pruned).toBe(1338);
    expect(nav.stats.links).toBe(39226);
    expect(nav.stats.stacked).toBe(0);
    expect(nav.stats.climbLinks).toBe(0);
    expect(fingerprint(nav)).toEqual({
      links: 4845636,
      climb: 0,
      linkLayer: 0,
      height: 5274.150013640523,
    });
  });

  it('stacks no column and offers no mantle, because the grey box has neither', () => {
    expect(columnsWithLayers(nav, 2)).toBe(0);
    // Every link therefore lands on layer 0, which is what a zero `linkLayer` word means.
    expect(fingerprint(nav).linkLayer).toBe(0);
  });

  it('stands every cell at its own centre, because the grey box does not ask otherwise', () => {
    // `navBody` is off here, and off is the old graph exactly: the bake asks about the cell
    // centre, so no cell carries a standing point anywhere else and `pointX` is `centerX` for
    // all of them. This is the assertion that says a map which did not opt in did not move.
    expect(GREYBOX_MAP.navBody).toBeUndefined();
    for (let n = 0; n < nav.cellCount; n++) {
      if (nav.walkable[n] !== 1) continue;
      expect(nav.fitAt[n]).toBe(0);
      expect(nav.pointX(n)).toBe(nav.centerX(nav.indexOfX(n)));
      expect(nav.pointZ(n)).toBe(nav.centerZ(nav.indexOfZ(n)));
    }
  });

  it('leaves the walkable array agreeing with the count it reports', () => {
    // `stats.walkable` is decremented by the prune, so the array is the authority on both.
    expect(walkableNodes(nav)).toBe(nav.stats.walkable);
    expect(nav.stats.pruned).toBeGreaterThan(0);
  });

  it('scatters patrol destinations on the lattice, every one of them reachable', () => {
    const patrol = samplePatrolCells(nav, 7);
    expect(Array.from(patrol)).toEqual([
      735, 749, 763, 777, 791, 805, 819, 2190, 2309, 2323, 2337, 2351, 2261, 2275, 3647, 3661,
      3675, 3703, 3717, 3731, 5103, 5117, 5131, 5145, 5159, 5173, 4979, 6559, 6573, 6587, 6601,
      6615, 6629, 6747, 7703, 7717, 7731, 7745, 7759, 7773, 7787, 5432, 5439, 5446,
    ]);
    // Taken from the pruned grid: a patrol goal A* cannot solve is a bot standing still.
    for (const node of patrol) expect(nav.walkable[node]).toBe(1);
    expect(new Set(patrol).size).toBe(patrol.length);
  });
});

describe('baking the navmesh on Depot', () => {
  const nav = bake(DEPOT_MAP);

  it('honours the map own layer count and its opt-in to mantles', () => {
    expect(DEPOT_MAP.navLayers).toBe(3);
    expect(DEPOT_MAP.navClimb).toBe(true);
    expect([nav.dimX, nav.dimZ, nav.layers]).toEqual([128, 140, 3]);
  });

  it('finds the same graph it has always found, mantles included', () => {
    expect(nav.stats.cells).toBe(53760);
    expect(nav.stats.walkable).toBe(13616);
    expect(nav.stats.pruned).toBe(3876);
    // Two fewer than before the edge check: one step off a 2.65 m ledge at each end of the map,
    // straight into the side of a container that overhangs the floor it led to.
    expect(nav.stats.links).toBe(101014);
    expect(nav.stats.stacked).toBe(430);
    expect(nav.stats.climbLinks).toBe(98);
    expect(fingerprint(nav)).toEqual({
      links: 12544344,
      climb: 957,
      linkLayer: 7632205,
      height: 27915.434393167496,
    });
    expect(walkableNodes(nav)).toBe(nav.stats.walkable);
  });

  it('stacks the yard under the container roofs, and never finds a third surface', () => {
    // 430 columns still carry two surfaces once the prune has run. Asking for three layers is
    // what *allows* a third, and on the shipped geometry no column has one — pinned because it
    // is a fact about the map a reader would otherwise have to bake to learn.
    expect(columnsWithLayers(nav, 2)).toBe(430);
    expect(columnsWithLayers(nav, 3)).toBe(0);
    // And `stats.stacked` agrees with the grid (BACKLOG #8, fixed 2026-11-22). It used to report
    // the 1,810 columns phase 1 found, including the 1,380 whose upper surface was then thrown
    // away as unreachable, while `walkable` and `links` beside it were both corrected after the
    // prune. This last assertion was the reverse of itself: `stacked` *greater than* the number
    // of columns that actually carry two.
    expect(nav.stats.stacked).toBe(columnsWithLayers(nav, 2));
  });

  it('marks a mantle as a link and as a climb, never as a climb alone', () => {
    let climbs = 0;
    for (let i = 0; i < nav.cellCount; i++) {
      const climb = nav.climb[i] ?? 0;
      const links = nav.links[i] ?? 0;
      // A climb is an edge in the graph first: A* must be able to see it without knowing how.
      expect(climb & ~links).toBe(0);
      // Every climb is a straight-on approach, so no climb bit may sit in the diagonal nibble.
      expect(climb & 0xf0).toBe(0);
      for (let d = 0; d < 8; d++) if ((climb & (1 << d)) !== 0) climbs++;
    }
    expect(climbs).toBe(nav.stats.climbLinks);
    expect(climbs).toBe(98);
  });

  it('samples the elevated routes as well as the floor', () => {
    const patrol = samplePatrolCells(nav, 7);
    expect(patrol.length).toBe(103);
    expect(Array.from(patrol).slice(0, 9)).toEqual([903, 917, 931, 945, 959, 973, 989, 1001, 887]);
    expect(Array.from(patrol).reduce((sum, node) => sum + node, 0)).toBe(975188);
    for (const node of patrol) expect(nav.walkable[node]).toBe(1);
    expect(new Set(patrol).size).toBe(patrol.length);
    // The tail of the scatter is the fine pass, which only takes surfaces off the ground.
    expect(Array.from(patrol).filter((node) => (nav.height[node] ?? 0) >= 1).length).toBe(17);
  });

  it('spaces the lattice by the metres it is asked for', () => {
    // 7 m at 0.5 m cells is a stride of 14, so a coarser spacing can only take fewer points.
    expect(samplePatrolCells(nav, 14).length).toBeLessThan(samplePatrolCells(nav, 7).length);
    expect(samplePatrolCells(nav, 0).length).toBeGreaterThan(samplePatrolCells(nav, 7).length);
  });
});

/** A two metre platform on a floor, with or without a thin rail standing along its east edge. */
function platform(rail: boolean): NavGrid {
  const bounds = { min: { x: 0, y: -2, z: 0 }, max: { x: 12, y: 6, z: 12 } };
  const set = new ColliderSet(3);
  set.add({ x: 6, y: -0.5, z: 6 }, { x: 24, y: 1, z: 24 }, 0, 0, 0, 'floor');
  set.add({ x: 6, y: 1, z: 6 }, { x: 4, y: 2, z: 4 }, 0, 0, 0, 'concrete');
  if (rail) set.add({ x: 8, y: 2.5, z: 6 }, { x: 0.06, y: 1, z: 4 }, 0, 0, 0, 'wood');

  const map1Like = { ...DEPOT_MAP, navBody: true, navLayers: 2 };
  return bakeNavmesh(new CollisionWorld(set, bounds, 4), bounds, {
    ...navBakeOptionsFor(map1Like, DEFAULT_MOVEMENT_CONFIG),
    // Both levels are seeded: the way down is one-way, so the top is not reached from below.
    seeds: [{ x: 2, y: 0, z: 2 }, { x: 6, y: 2, z: 6 }],
  });
}

/** Links that step off the platform to the floor, past its east edge and past its west one. */
function dropsOff(nav: NavGrid): { east: number; west: number } {
  let east = 0;
  let west = 0;
  for (let node = 0; node < nav.cellCount; node++) {
    if (nav.walkable[node] !== 1 || nav.heightAt(node) < 1) continue;
    for (let d = 0; d < 4; d++) {
      const to = nav.neighbour(node, d);
      if (to < 0 || nav.heightAt(to) > 1) continue;
      if (nav.pointX(to) > 8) east++;
      if (nav.pointX(to) < 4) west++;
    }
  }
  return { east, west };
}

describe('stepping off a ledge', () => {
  it('is a link over an open edge', () => {
    const drops = dropsOff(platform(false));
    expect(drops.east).toBeGreaterThan(0);
    expect(drops.west).toBe(drops.east);
  });

  it('is not a link where a rail stands along the edge, and still is on the open side', () => {
    const drops = dropsOff(platform(true));
    expect(drops.east).toBe(0);
    expect(drops.west).toBeGreaterThan(0);
  });
});

/**
 * The same bake, handed back a slice at a time (2026-12-20).
 *
 * `bakeNavmesh` is a drain over this, so everything above already proves the sliced walk
 * produces the right graph -- those fingerprints run through it. What is left to pin is the
 * slicing itself: that it really does suspend, that it suspends often enough to be worth
 * having, and that stopping it early stops it.
 */
describe('baking the navmesh a slice at a time', () => {
  /** Drive it to the end, collecting every suspension. */
  function drain(def: MapDef): { slices: NavBakeSlice[]; nav: NavGrid } {
    const collision = loadMapCollision(def);
    const steps = bakeNavmeshChunked(
      collision.collision,
      def.navBounds,
      navBakeOptionsFor(def, DEFAULT_MOVEMENT_CONFIG),
    );
    const slices: NavBakeSlice[] = [];
    for (;;) {
      const step = steps.next();
      if (step.done === true) return { slices, nav: step.value };
      slices.push(step.value);
    }
  }

  it('bakes the same graph the one-call form bakes, to the last bit', () => {
    const { nav } = drain(DEPOT_MAP);
    const whole = bake(DEPOT_MAP);

    expect(fingerprint(nav)).toEqual(fingerprint(whole));
    expect(nav.stats.walkable).toBe(whole.stats.walkable);
    expect(nav.stats.links).toBe(whole.stats.links);
    expect(nav.stats.pruned).toBe(whole.stats.pruned);
    expect(nav.stats.stacked).toBe(whole.stats.stacked);
    expect(nav.stats.climbLinks).toBe(whole.stats.climbLinks);
  });

  it('suspends many times on a real map, which is the whole point of it', () => {
    const { slices } = drain(DEPOT_MAP);

    // 53,760 cells over 128x140 columns: the column walk alone owes 70 suspensions.
    expect(slices.length).toBeGreaterThan(70);
  });

  it('walks the phases in order and never doubles back inside one', () => {
    const { slices } = drain(DEPOT_MAP);
    const phases = slices.map((s) => s.phase).filter((p, i, all) => p !== all[i - 1]);

    // Depot prunes, so it relinks. Every map does the first two.
    expect(phases).toEqual(['columns', 'links', 'relink']);
    for (let i = 1; i < slices.length; i++) {
      const prev = slices[i - 1];
      const here = slices[i];
      if (prev === undefined || here === undefined || prev.phase !== here.phase) continue;
      expect(here.done).toBeGreaterThan(prev.done);
      expect(here.done).toBeLessThanOrEqual(here.total);
    }
  });

  it('never walks more than one slice of work between two suspensions', () => {
    const { slices } = drain(DEPOT_MAP);
    // The sizes `NavBake` declares. A slice that grew past them would be a frame that grew
    // past its budget, which is the fault this whole thing exists to stop.
    const cap: Record<string, number> = { columns: 256, links: 2048, relink: 2048 };
    for (let i = 0; i < slices.length; i++) {
      const here = slices[i];
      if (here === undefined) continue;
      const prev = slices[i - 1];
      const from = prev !== undefined && prev.phase === here.phase ? prev.done : 0;
      expect(here.done - from).toBeLessThanOrEqual(cap[here.phase] ?? 0);
    }
  });

  it('ends each phase on the last thing it had to walk, so nothing is skipped', () => {
    const { slices, nav } = drain(DEPOT_MAP);
    const last = (phase: string): NavBakeSlice | undefined =>
      [...slices].reverse().find((s) => s.phase === phase);

    expect(last('columns')?.done).toBe(nav.columnCount);
    expect(last('links')?.done).toBe(nav.cellCount);
    expect(last('relink')?.done).toBe(nav.cellCount);
  });

  it('stops when it is told to, and hands back nothing', () => {
    const collision = loadMapCollision(GREYBOX_MAP);
    const steps = bakeNavmeshChunked(
      collision.collision,
      GREYBOX_MAP.navBounds,
      navBakeOptionsFor(GREYBOX_MAP, DEFAULT_MOVEMENT_CONFIG),
    );
    steps.next();
    const stopped = steps.return(undefined as unknown as NavGrid);

    expect(stopped.done).toBe(true);
    expect(steps.next().done).toBe(true);
  });

  it('counts `bakeMs` as the work it did, not as the wall it was suspended across', () => {
    // The clock installed at the top of this file ticks a millisecond per read, so a thousand
    // added between two resumptions is a thousand milliseconds of a caller doing something
    // else -- rendering a frame, in the game. A bake that reported wall time would come back
    // with tens of thousands of them; this one owes only what it spent inside itself.
    const collision = loadMapCollision(GREYBOX_MAP);
    const steps = bakeNavmeshChunked(
      collision.collision,
      GREYBOX_MAP.navBounds,
      navBakeOptionsFor(GREYBOX_MAP, DEFAULT_MOVEMENT_CONFIG),
    );
    let suspensions = 0;
    for (;;) {
      const step = steps.next();
      if (step.done === true) {
        expect(suspensions).toBeGreaterThan(50);
        expect(step.value.stats.bakeMs).toBeLessThan(suspensions * 1000);
        return;
      }
      suspensions++;
      fakeNow += 1000;
    }
  });
});
