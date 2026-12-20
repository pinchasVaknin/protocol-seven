import { beforeEach, describe, expect, it } from 'vitest';
import { navBakeOptionsFor } from '../../shared/ai/BotDirector';
import { installClock } from '../../shared/core/Clock';
import { cloneMovementConfig, DEFAULT_MOVEMENT_CONFIG, type MovementConfig } from '../../shared/player/MovementConfig';
import { loadMapCollision } from '../../shared/world/MapLoader';
import type { MapDef, MaterialKey } from '../../shared/world/maps/types';
import { NavCache } from './NavCache';

/**
 * A navmesh baked once per map per page (2026-12-20).
 *
 * Two things are being guarded, and the second is the one that could ship a bug nobody sees for
 * a week. The first is the saving: a second ask for a map does not bake. The second is the key —
 * the tuning panel writes into the live `MovementConfig`, so a cache that keyed on the map id
 * alone would hand a bot the graph of a world whose slope limit had since changed, and the bot
 * would walk up a wall that is no longer walkable. Every field the bake reads is changed here in
 * turn, and the cache is required to miss on each one.
 *
 * The map is a floor slab three metres square with one spawn on it, so a bake is a handful of
 * cells and a test can afford a dozen of them.
 */

// The bake stamps its own duration from the shared clock, which has no default in a test.
let fakeNow = 0;
installClock({ nowMs: () => fakeNow++ });

const TINY: MapDef = {
    id: 'mp_navcache_tiny',
    name: 'TINY',
    brushes: [
        {
            position: { x: 0, y: -0.25, z: 0 },
            size: { x: 3, y: 0.5, z: 3 },
            rotationY: 0,
            material: 'concrete' as MaterialKey,
        },
    ],
    props: [],
    spawns: [{ team: 'A', position: { x: 0, y: 0, z: 0 }, facingYaw: 0, radius: 0.5 }],
    lights: [],
    ambient: {
        fogColor: 0x101010,
        fogNear: 1,
        fogFar: 40,
        sky: { zenith: 0x202020, falloff: 1, disc: { color: 0xffffff, sizeDeg: 1, glowDeg: 1, intensity: 0 } },
    },
    coverPoints: [],
    objectives: [],
    navBounds: { min: { x: -2, y: -1, z: -2 }, max: { x: 2, y: 3, z: 2 } },
} as unknown as MapDef;

const OTHER: MapDef = { ...TINY, id: 'mp_navcache_other', name: 'OTHER' };

/**
 * Forty metres of floor rather than three: a bake with enough columns in it to need many
 * slices, for the tests that are about the slicing rather than about the cache.
 */
const WIDE: MapDef = {
    ...TINY,
    id: 'mp_navcache_wide',
    name: 'WIDE',
    brushes: [
        {
            position: { x: 0, y: -0.25, z: 0 },
            size: { x: 40, y: 0.5, z: 40 },
            rotationY: 0,
            material: 'concrete' as MaterialKey,
        },
    ],
    navBounds: { min: { x: -20, y: -1, z: -20 }, max: { x: 20, y: 3, z: 20 } },
} as unknown as MapDef;

function worldFor(def: MapDef): ReturnType<typeof loadMapCollision>['collision'] {
    return loadMapCollision(def).collision;
}

/** The default config with one field moved, the way the tuning panel moves it. */
function tuned(patch: Partial<MovementConfig>): MovementConfig {
    return Object.assign(cloneMovementConfig(DEFAULT_MOVEMENT_CONFIG), patch);
}

describe('NavCache: what it saves', () => {
    let cache: NavCache;
    beforeEach(() => {
        cache = new NavCache();
    });

    it('bakes on the first ask', () => {
        const grid = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        expect(grid.cellCount).toBeGreaterThan(0);
        expect(cache.report().bakes).toBe(1);
        expect(cache.report().hits).toBe(0);
    });

    it('answers every later ask with the very same grid, and bakes nothing', () => {
        const first = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        const second = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        const third = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        expect(second).toBe(first);
        expect(third).toBe(first);
        expect(cache.report().bakes).toBe(1);
        expect(cache.report().hits).toBe(2);
    });

    it('bakes each map once, not each ask once', () => {
        cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        cache.take(OTHER, worldFor(OTHER), DEFAULT_MOVEMENT_CONFIG);
        cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        cache.take(OTHER, worldFor(OTHER), DEFAULT_MOVEMENT_CONFIG);
        expect(cache.report().bakes).toBe(2);
        expect(cache.report().hits).toBe(2);
        expect(cache.report().entries.map((e) => e.mapId).sort()).toEqual([OTHER.id, TINY.id]);
    });

    it('reports what each grid costs in time and in memory', () => {
        cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        const report = cache.report();
        expect(report.entries).toHaveLength(1);
        expect(report.bytes).toBeGreaterThan(0);
        expect(report.bytes).toBe(report.entries[0]?.bytes);
    });

    it('looks up without baking, and says so plainly when it holds nothing', () => {
        expect(cache.lookup(TINY, DEFAULT_MOVEMENT_CONFIG)).toBe(null);
        expect(cache.report().bakes).toBe(0);
        const grid = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        expect(cache.lookup(TINY, DEFAULT_MOVEMENT_CONFIG)).toBe(grid);
        // A lookup is not an ask: it moves neither counter.
        expect(cache.report()).toMatchObject({ bakes: 1, hits: 0 });
    });

    it('keeps a grid somebody else baked, so the next ask does not bake it again', () => {
        const outside = cache.take(OTHER, worldFor(OTHER), DEFAULT_MOVEMENT_CONFIG);
        const fresh = new NavCache();
        fresh.remember(TINY, DEFAULT_MOVEMENT_CONFIG, outside);
        expect(fresh.report().adopted).toBe(1);
        expect(fresh.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG)).toBe(outside);
        expect(fresh.report().bakes).toBe(0);
    });

    it('does not let a handed grid displace one it baked itself', () => {
        const mine = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        const other = new NavCache().take(OTHER, worldFor(OTHER), DEFAULT_MOVEMENT_CONFIG);
        cache.remember(TINY, DEFAULT_MOVEMENT_CONFIG, other);
        expect(cache.lookup(TINY, DEFAULT_MOVEMENT_CONFIG)).toBe(mine);
        expect(cache.report().adopted).toBe(0);
    });

    it('forgets everything on clear, counters included', () => {
        cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        cache.clear();
        expect(cache.lookup(TINY, DEFAULT_MOVEMENT_CONFIG)).toBe(null);
        expect(cache.report()).toMatchObject({ bakes: 0, hits: 0, adopted: 0, bytes: 0 });
        expect(cache.report().entries).toHaveLength(0);
    });
});

describe('NavCache: what the key has to notice', () => {
    let cache: NavCache;
    beforeEach(() => {
        cache = new NavCache();
    });

    /** The default bake, then the same map under `movement`: did it bake a second time? */
    function missesOn(movement: MovementConfig, def: MapDef = TINY): boolean {
        cache.clear();
        const first = cache.take(def, worldFor(def), DEFAULT_MOVEMENT_CONFIG);
        const second = cache.take(def, worldFor(def), movement);
        return second !== first && cache.report().bakes === 2;
    }

    // A map that opts into climbing, so `mantleHeight` and `dropHeight` reach the options at
    // all -- on a map without `navClimb` they are pinned to zero whatever the config says.
    const CLIMBS: MapDef = { ...TINY, id: 'mp_navcache_climbs', navClimb: true } as unknown as MapDef;

    it('misses when the capsule changes, because a narrower body fits where a wider one does not', () => {
        expect(missesOn(tuned({ capsuleRadius: DEFAULT_MOVEMENT_CONFIG.capsuleRadius + 0.1 }))).toBe(true);
    });

    it('misses when the standing height changes, because headroom is what makes a cell walkable', () => {
        expect(missesOn(tuned({ standHeight: DEFAULT_MOVEMENT_CONFIG.standHeight + 0.2 }))).toBe(true);
    });

    it('misses when the step height changes, because it decides which neighbours are linked', () => {
        expect(missesOn(tuned({ stepHeight: DEFAULT_MOVEMENT_CONFIG.stepHeight + 0.1 }))).toBe(true);
    });

    it('misses when the ground snap changes, because it is the drop a link may cross', () => {
        expect(missesOn(tuned({ groundSnapDist: DEFAULT_MOVEMENT_CONFIG.groundSnapDist + 0.1 }))).toBe(true);
    });

    it('misses when the slope limit changes, because it is which surfaces count as floor', () => {
        expect(missesOn(tuned({ maxSlopeDeg: DEFAULT_MOVEMENT_CONFIG.maxSlopeDeg + 5 }))).toBe(true);
    });

    it('misses when the mantle height changes, on a map that climbs', () => {
        expect(missesOn(tuned({ mantleMaxHeight: DEFAULT_MOVEMENT_CONFIG.mantleMaxHeight + 0.2 }), CLIMBS)).toBe(true);
    });

    it('misses when the collision skin changes, which is not an option but is read by the bake', () => {
        // `overlapCapsule` pads its broadphase by the skin and compares contact depth against
        // it, so the same geometry with a different skin is a different clearance test.
        expect(missesOn(tuned({ collisionSkin: DEFAULT_MOVEMENT_CONFIG.collisionSkin * 4 }))).toBe(true);
    });

    it('hits when a movement field the bake never reads is tuned', () => {
        // Air control is not in the options and not in the broadphase: the graph is the same
        // graph, and re-baking for it would be 162 ms of nothing on Crownstone.
        expect(missesOn(tuned({ airControl: DEFAULT_MOVEMENT_CONFIG.airControl * 0.5 }))).toBe(false);
        expect(cache.report().hits).toBe(1);
    });

    it('misses for two maps that differ only in how many layers they bake', () => {
        const flat = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        const stacked = { ...TINY, navLayers: 3 } as unknown as MapDef;
        expect(cache.take(stacked, worldFor(stacked), DEFAULT_MOVEMENT_CONFIG)).not.toBe(flat);
        expect(cache.report().bakes).toBe(2);
    });

    it('misses for a map that opens climbing, which adds real edges to the graph', () => {
        const flat = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
        expect(cache.take(CLIMBS, worldFor(CLIMBS), DEFAULT_MOVEMENT_CONFIG)).not.toBe(flat);
    });

    /**
     * The tripwire.
     *
     * `keyOf` writes the options out field by field on purpose, so adding one to
     * `NavBakeOptions` without adding it to the key is possible. This is what makes that
     * mistake loud: if you are here because this failed, put the new field in `keyOf` first,
     * give it a test above, and then add its name to this list.
     */
    it('knows every field a bake reads, so a new one cannot slip past the key', () => {
        const options = navBakeOptionsFor(TINY, DEFAULT_MOVEMENT_CONFIG);
        expect(Object.keys(options).sort()).toEqual(
            [
                'asBody',
                'capsuleRadius',
                'cellSize',
                'dropHeight',
                'layers',
                'mantleHeight',
                'maxDrop',
                'minGroundY',
                'seeds',
                'standHeight',
                'stepHeight',
            ].sort(),
        );
    });
});

/**
 * The bake fed a budget a frame (2026-12-20).
 *
 * Part two of the same fix. Part one stopped the second match on a map paying for a bake; this
 * is what stops the *first* one paying for it in one 162 ms lump. The cache owns the suspended
 * bake because it owns the key: a caller pumping frame after frame must be continuing the same
 * bake, not starting a fresh one each time, and the key is the only thing that can tell.
 */
describe('NavCache: the bake spread over frames', () => {
  let cache: NavCache;
  beforeEach(() => {
    cache = new NavCache();
  });

  it('finishes in one call when the budget is generous, and holds the grid', () => {
    expect(cache.pump(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG, 10_000)).toBe(true);
    expect(cache.lookup(TINY, DEFAULT_MOVEMENT_CONFIG)).not.toBe(null);
    expect(cache.report()).toMatchObject({ bakes: 1, pending: 0 });
  });

  it('takes several calls on no budget at all, and always moves at least one slice', () => {
    // A caller cannot starve it by handing it nothing: a zero budget still runs one slice, so
    // the bake advances on every frame it is asked about rather than on none of them.
    let calls = 0;
    while (!cache.pump(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG, 0)) {
      calls++;
      expect(calls).toBeLessThan(1000);
      // Not held until it is finished: a half-baked graph is not an answer.
      expect(cache.lookup(TINY, DEFAULT_MOVEMENT_CONFIG)).toBe(null);
      expect(cache.report().pending).toBe(1);
    }
    expect(calls).toBeGreaterThan(0);
    expect(cache.report()).toMatchObject({ bakes: 1, pending: 0 });
  });

  it('continues the same bake rather than starting one per call', () => {
    // Forty metres of floor, so three slices are nowhere near the end of it.
    expect(cache.pump(WIDE, worldFor(WIDE), DEFAULT_MOVEMENT_CONFIG, 0)).toBe(false);
    expect(cache.pump(WIDE, worldFor(WIDE), DEFAULT_MOVEMENT_CONFIG, 0)).toBe(false);
    expect(cache.pump(WIDE, worldFor(WIDE), DEFAULT_MOVEMENT_CONFIG, 0)).toBe(false);

    // One bake in flight over three calls, and the counter has not moved: a cache that keyed
    // the pending bake wrongly would show three, or would never finish.
    expect(cache.report().pending).toBe(1);
    expect(cache.report().bakes).toBe(0);
  });

  it('gets further on a real budget than on none, which is what a budget is for', () => {
    const slow = new NavCache();
    let slowCalls = 0;
    while (!slow.pump(WIDE, worldFor(WIDE), DEFAULT_MOVEMENT_CONFIG, 0)) slowCalls++;

    const fast = new NavCache();
    let fastCalls = 0;
    while (!fast.pump(WIDE, worldFor(WIDE), DEFAULT_MOVEMENT_CONFIG, 20)) fastCalls++;

    expect(slowCalls).toBeGreaterThan(20);
    expect(fastCalls).toBeLessThan(slowCalls);
  });

  it('is a no-op once the map is held, whatever the budget', () => {
    cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
    expect(cache.pump(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG, 0)).toBe(true);
    expect(cache.report()).toMatchObject({ bakes: 1, pending: 0 });
  });

  it('lets `take` finish a bake that is already in flight, instead of baking a second one', () => {
    // This is the launch the player cut short: the pictures were still up when the world went
    // to build, and the grid half of it exists already.
    cache.pump(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG, 0);
    expect(cache.report().pending).toBe(1);

    const grid = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);

    expect(grid.stats.walkable).toBeGreaterThan(0);
    expect(cache.report()).toMatchObject({ bakes: 1, hits: 0, pending: 0 });
    expect(cache.lookup(TINY, DEFAULT_MOVEMENT_CONFIG)).toBe(grid);
  });

  it('drops a bake in flight when the launch it belonged to is abandoned', () => {
    cache.pump(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG, 0);
    cache.abandonPending();

    expect(cache.report()).toMatchObject({ bakes: 0, pending: 0 });
    expect(cache.lookup(TINY, DEFAULT_MOVEMENT_CONFIG)).toBe(null);
    // And the next ask starts over and still gets a whole graph.
    expect(cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG).stats.walkable).toBeGreaterThan(0);
  });

  it('bakes the same graph whether it ran in one call or over many', () => {
    const whole = cache.take(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG);
    const sliced = new NavCache();
    while (!sliced.pump(TINY, worldFor(TINY), DEFAULT_MOVEMENT_CONFIG, 0)) {
      /* a slice a call */
    }
    const grid = sliced.lookup(TINY, DEFAULT_MOVEMENT_CONFIG);

    expect(grid?.stats.walkable).toBe(whole.stats.walkable);
    expect(grid?.stats.links).toBe(whole.stats.links);
    expect([...(grid?.height ?? [])]).toEqual([...whole.height]);
    expect([...(grid?.links ?? [])]).toEqual([...whole.links]);
  });
});
