import { describe, expect, it } from 'vitest';
import { MAPS } from '../../shared/modes/ModeRegistry';
import { EFlag, makeEntitySnapshot, type EntitySnapshot } from '../../shared/net/Snapshot';
import { DEFAULT_MOVEMENT_CONFIG } from '../../shared/player/MovementConfig';
import { ColliderSet } from '../../shared/world/ColliderSet';
import { CollisionWorld } from '../../shared/world/CollisionWorld';
import { makeRayHit } from '../../shared/world/Geometry';
import { loadMapCollision } from '../../shared/world/MapLoader';
import {
  clearLine,
  LINGER_MS,
  MAX_LOOK_AHEAD_S,
  NEAR_RADIUS_M,
  RelevanceTracker,
  relevantNow,
  type RelevanceContext,
} from './Relevance';

/**
 * Who each player is told about (anti-wallhack phase 1).
 *
 * The exact cases run in a room built for them — a wall across x = 0 with a two-metre doorway in
 * it at |z| < 1 — so each one is a line drawn on paper. The properties at the end run on FOUNDRY.
 */

function room(): CollisionWorld {
  const set = new ColliderSet(8);
  set.add({ x: 0, y: -1, z: 0 }, { x: 60, y: 2, z: 60 }, 0, 0, 0, 'floor');
  // Two wall pieces, z in [-10, -1] and [1, 10]; the gap between them is the doorway.
  set.add({ x: 0, y: 2, z: -5.5 }, { x: 0.3, y: 4, z: 9 }, 0, 0, 0, 'concrete');
  set.add({ x: 0, y: 2, z: 5.5 }, { x: 0.3, y: 4, z: 9 }, 0, 0, 0, 'concrete');
  const world = new CollisionWorld(set, { min: { x: -30, y: -8, z: -30 }, max: { x: 30, y: 24, z: 30 } }, 4);
  world.configure(DEFAULT_MOVEMENT_CONFIG.maxSlopeDeg, DEFAULT_MOVEMENT_CONFIG.collisionSkin);
  return world;
}

const ROOM = room();

function body(entityId: number, x: number, z: number, team: 'A' | 'B', vx = 0, vz = 0): EntitySnapshot {
  const e = makeEntitySnapshot();
  e.entityId = entityId;
  e.x = x;
  e.y = 0;
  e.z = z;
  e.vx = vx;
  e.vz = vz;
  e.flags = EFlag.Alive | (team === 'B' ? EFlag.TeamB : 0);
  return e;
}

function ctx(lookAheadSec = 0, freeForAll = false, world = ROOM): RelevanceContext {
  return { world, freeForAll, lookAheadSec };
}

const hit = makeRayHit();
const relevant = (c: RelevanceContext, viewer: EntitySnapshot, target: EntitySnapshot): boolean =>
  relevantNow(c, viewer, target, -1, hit).relevant;

describe('relevance in a room with one wall and one doorway', () => {
  const viewer = body(1, -5, 0, 'A');

  it('hides an enemy behind the wall', () => {
    expect(relevant(ctx(), body(2, 5, -5, 'B'), body(3, -5, -5, 'A'))).toBe(false);
    expect(relevant(ctx(), viewer, body(2, 5, 5, 'B'))).toBe(false);
  });

  it('shows an enemy through the doorway', () => {
    expect(relevant(ctx(), viewer, body(2, 5, 0, 'B'))).toBe(true);
  });

  it('shows a body the wall only half covers — one shoulder is enough', () => {
    // From x = -5 the doorway edge at z = 1 projects to z = 2 at x = 5; a body centred 0.15 past
    // it has its near shoulder still in the opening.
    expect(relevant(ctx(), viewer, body(2, 5, 2.15, 'B'))).toBe(true);
  });

  it('shows an enemy about to step into view before it does (the peek look-ahead)', () => {
    // Behind the wall at z = 3, running toward the doorway at 6 m/s.
    const runner = body(2, 5, 3, 'B', 0, -6);
    expect(relevant(ctx(0), viewer, runner)).toBe(false);
    expect(relevant(ctx(0.3), viewer, runner)).toBe(true);
  });

  it('shows the enemy to a viewer about to step into the doorway', () => {
    const viewerRunning = body(1, -5, 4, 'A', 0, -8);
    const target = body(2, 5, -1.5, 'B');
    expect(relevant(ctx(0), viewerRunning, target)).toBe(false);
    expect(relevant(ctx(0.4), viewerRunning, target)).toBe(true);
  });

  it('shows an enemy standing still behind the corner before it can step out — the audit\'s case', () => {
    // At z = 2.5 nothing of it is in the doorway's line from x = -5, and it is not moving, so its
    // velocity predicts nothing. Sprinting sideways for 0.25 s puts it at z = 0.8: in the doorway.
    const waiting = body(2, 5, 2.5, 'B');
    expect(relevant(ctx(0), viewer, waiting)).toBe(false);
    expect(relevant(ctx(0.25), viewer, waiting)).toBe(true);
  });

  it('shows a crouched enemy behind low cover, which can stand up faster than a snapshot', () => {
    const set = new ColliderSet(4);
    set.add({ x: 0, y: -1, z: 0 }, { x: 60, y: 2, z: 60 }, 0, 0, 0, 'floor');
    // Waist-high cover, 1.4 m, across the whole room.
    set.add({ x: 0, y: 0.7, z: 0 }, { x: 0.3, y: 1.4, z: 40 }, 0, 0, 0, 'concrete');
    const low = new CollisionWorld(set, { min: { x: -30, y: -8, z: -30 }, max: { x: 30, y: 24, z: 30 } }, 4);
    low.configure(DEFAULT_MOVEMENT_CONFIG.maxSlopeDeg, DEFAULT_MOVEMENT_CONFIG.collisionSkin);
    const crouched = body(2, 5, 0, 'B');
    crouched.heightScale = DEFAULT_MOVEMENT_CONFIG.crouchHeight / DEFAULT_MOVEMENT_CONFIG.standHeight;
    // Its crouched head is below the cover's top on the line from a standing eye; standing, it
    // would not be. The rule asks about the head it could have.
    expect(relevant(ctx(0, false, low), viewer, crouched)).toBe(true);
  });

  it(`always shows a body within ${NEAR_RADIUS_M} m, wall or not`, () => {
    expect(relevant(ctx(), body(1, -2, -5, 'A'), body(2, 2, -5, 'B'))).toBe(true);
  });

  it('always shows a teammate, and in free-for-all there are none', () => {
    const behindWall = body(2, 5, -5, 'A');
    expect(relevant(ctx(), viewer, behindWall)).toBe(true);
    expect(relevant(ctx(0, true), viewer, behindWall)).toBe(false);
  });
});

describe('the tracker', () => {
  it(`keeps a body for ${LINGER_MS} ms after it was last seen, then lets it go`, () => {
    const tracker = new RelevanceTracker();
    const viewer = body(1, -5, 0, 'A');
    expect(tracker.relevant(0, ctx(), viewer, body(2, 5, 0, 'B'))).toBe(true);
    const hidden = body(2, 5, 5, 'B');
    expect(tracker.relevant(100, ctx(), viewer, hidden)).toBe(true);
    expect(tracker.relevant(LINGER_MS - 1, ctx(), viewer, hidden)).toBe(true);
    expect(tracker.relevant(LINGER_MS + 1, ctx(), viewer, hidden)).toBe(false);
  });

  it('forgets a body whose id is gone, so a reused id does not inherit its linger', () => {
    const tracker = new RelevanceTracker();
    const viewer = body(1, -5, 0, 'A');
    tracker.relevant(0, ctx(), viewer, body(2, 5, 0, 'B'));
    tracker.forget(2);
    expect(tracker.relevant(100, ctx(), viewer, body(2, 5, 5, 'B'))).toBe(false);
  });

  it('keeps a body that hurt the viewer for the linger from the hit, seen or not (R9)', () => {
    const tracker = new RelevanceTracker();
    const viewer = body(1, -5, 0, 'A');
    const hidden = body(2, 5, 5, 'B');
    expect(tracker.relevant(0, ctx(), viewer, hidden)).toBe(false);
    tracker.reveal(2, 1000);
    expect(tracker.relevant(1000 + LINGER_MS - 1, ctx(), viewer, hidden)).toBe(true);
    expect(tracker.relevant(1000 + LINGER_MS + 1, ctx(), viewer, hidden)).toBe(false);
  });

  it('lets a dead spectator see whatever any living teammate sees', () => {
    const tracker = new RelevanceTracker();
    const blind = body(3, -5, -5, 'A');
    const seeing = body(4, -5, 0, 'A');
    const target = body(2, 5, 0, 'B');
    // Straight across the wall piece at z = -5: nothing of the body is in the doorway.
    expect(tracker.relevantToAny(0, ctx(), [blind], body(2, 5, -5, 'B'))).toBe(false);
    expect(tracker.relevantToAny(1000, ctx(), [blind, seeing], target)).toBe(true);
  });
});

describe('a hidden body is probed around the corner every other snapshot', () => {
  const STEP = 0.05;
  const viewer = body(1, -5, 0, 'A');
  const staggered = (world = ROOM, lookAheadSec = 0.15): RelevanceContext => ({ ...ctx(lookAheadSec, false, world), snapshotSec: STEP });

  /** The rays each of `n` successive evaluations of one body cost. */
  function costs(context: (world: CollisionWorld) => RelevanceContext, target: EntitySnapshot, n: number): number[] {
    const world = room();
    let rays = 0;
    const real = world.segmentClear.bind(world);
    world.segmentClear = (...args) => (rays++, real(...args));
    const tracker = new RelevanceTracker();
    const c = context(world);
    return Array.from({ length: n }, (_, i) => {
      rays = 0;
      tracker.relevant(i * 50, c, viewer, target);
      return rays;
    });
  }

  it('tests everything the first time, then alternates the direct rays with the full set', () => {
    const [first, second, third, fourth, fifth] = costs((w) => staggered(w), body(2, 5, 8, 'B'), 5) as [number, number, number, number, number];
    expect(first).toBeGreaterThan(20);
    expect(Math.min(second, third)).toBe(5);
    expect(Math.max(second, third)).toBe(first);
    expect([fourth, fifth]).toEqual([second, third]);
  });

  it('spreads two bodies across different snapshots, so a seat does not pay for all of them at once', () => {
    const even = costs((w) => staggered(w), body(2, 5, 8, 'B'), 3);
    const odd = costs((w) => staggered(w), body(3, 5, 8, 'B'), 3);
    expect(even[1]).not.toBe(odd[1]);
  });

  it('probes every snapshot when it is not told how long a snapshot is', () => {
    const [first, second, third] = costs((w) => ctx(0.15, false, w), body(2, 5, 8, 'B'), 3) as [number, number, number];
    expect([second, third]).toEqual([first, first]);
  });

  it('looks one snapshot further ahead round the corner, to make up for asking half as often', () => {
    // The nearest-to-the-doorway place where a body standing behind the wall is still hidden at
    // this look-ahead and found one snapshot further out.
    let z = 0;
    for (let at = 1.2; at < 9 && z === 0; at += 0.05) {
      if (!relevant(ctx(0.15), viewer, body(2, 5, at, 'B')) && relevant(ctx(0.15 + STEP), viewer, body(2, 5, at, 'B'))) z = at;
    }
    expect(z).toBeGreaterThan(0);

    expect(relevant(staggered(), viewer, body(2, 5, z, 'B'))).toBe(true);
  });

  it('still shows a body through the doorway at once, however long it was hidden', () => {
    const tracker = new RelevanceTracker();
    for (let i = 0; i < 4; i++) expect(tracker.relevant(i * 50, staggered(), viewer, body(2, 5, 8, 'B'))).toBe(false);
    for (const i of [4, 5]) {
      const fresh = new RelevanceTracker();
      for (let k = 0; k < i; k++) fresh.relevant(k * 50, staggered(), viewer, body(2, 5, 8, 'B'));
      expect(fresh.relevant(i * 50, staggered(), viewer, body(2, 5, 0, 'B'))).toBe(true);
    }
  });
});

describe('clearLine', () => {
  it('tries the last clear ray first and finds it again', () => {
    const viewer = body(1, -5, 0, 'A');
    const target = body(2, 5, 0, 'B');
    const first = clearLine(ROOM, viewer, target, 0, -1);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(clearLine(ROOM, viewer, target, 0, first)).toBe(first);
  });

  /**
   * The index it returns, and the per-call state behind it (B2a).
   *
   * `VisibilityAudit` reads the index as *the point first seen* — "with no look-ahead only the
   * five now-to-now rays are live, so the index is the point" — so the identity of the number is
   * an interface, not an implementation detail. And every derived value in here (the eye, the
   * perpendicular, the two reaches) belongs to one pair: these pin that two pairs tested one
   * after another, or interleaved, cannot see each other's.
   */
  it('returns one of the five now-to-now points when nothing looks ahead', () => {
    const ray = clearLine(ROOM, body(1, -5, 0, 'A'), body(2, 5, 0, 'B'), 0, -1);
    expect(ray).toBeGreaterThanOrEqual(0);
    expect(ray).toBeLessThan(5);
  });

  it('answers a pair the same whether or not another pair was tested in between', () => {
    const viewer = body(1, -5, 0, 'A');
    const seen = body(2, 5, 0, 'B');
    const blocked = body(3, 5, 5, 'B');

    const aloneSeen = clearLine(ROOM, viewer, seen, 0, -1);
    const aloneBlocked = clearLine(ROOM, viewer, blocked, 0, -1);
    expect(aloneSeen).toBeGreaterThanOrEqual(0);
    expect(aloneBlocked).toBe(-1);

    // Interleaved, with each one's hint carried as the tracker would carry it.
    expect(clearLine(ROOM, viewer, seen, 0, -1)).toBe(aloneSeen);
    expect(clearLine(ROOM, viewer, blocked, 0, -1)).toBe(aloneBlocked);
    expect(clearLine(ROOM, viewer, seen, 0, aloneSeen)).toBe(aloneSeen);
    expect(clearLine(ROOM, viewer, blocked, 0, aloneSeen)).toBe(aloneBlocked);
    expect(clearLine(ROOM, viewer, seen, 0, -1)).toBe(aloneSeen);
  });

  it('clamps the look-ahead at MAX_LOOK_AHEAD_S and treats a negative one as none', () => {
    const viewer = body(1, -5, 0, 'A');
    // Behind the wall and running for the doorway: how far it is extrapolated decides the answer.
    const target = body(2, 5, 6, 'B', 0, -12);

    const atCap = clearLine(ROOM, viewer, target, MAX_LOOK_AHEAD_S, -1);
    expect(clearLine(ROOM, viewer, target, MAX_LOOK_AHEAD_S * 10, -1)).toBe(atCap);
    expect(clearLine(ROOM, viewer, target, 1000, -1)).toBe(atCap);

    const none = clearLine(ROOM, viewer, target, 0, -1);
    expect(clearLine(ROOM, viewer, target, -5, -1)).toBe(none);
  });

  it('ignores a hint that is not a ray', () => {
    const viewer = body(1, -5, 0, 'A');
    const target = body(2, 5, 0, 'B');
    const found = clearLine(ROOM, viewer, target, 0, -1);
    expect(clearLine(ROOM, viewer, target, 0, 999)).toBe(found);
    expect(clearLine(ROOM, viewer, target, 0, -7)).toBe(found);
  });
});

describe('on FOUNDRY', () => {
  const entry = MAPS.find((m) => m.id === 'mp_foundry');
  if (entry === undefined) throw new Error('no FOUNDRY');
  const world = loadMapCollision(entry.def).collision;
  const b = entry.def.navBounds;

  function randomPairs(n: number): Array<[EntitySnapshot, EntitySnapshot]> {
    let seed = 7;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const out: Array<[EntitySnapshot, EntitySnapshot]> = [];
    while (out.length < n) {
      const a = body(1, b.min.x + rnd() * (b.max.x - b.min.x), b.min.z + rnd() * (b.max.z - b.min.z), 'A', rnd() * 8 - 4, rnd() * 8 - 4);
      const t = body(2, b.min.x + rnd() * (b.max.x - b.min.x), b.min.z + rnd() * (b.max.z - b.min.z), 'B', rnd() * 8 - 4, rnd() * 8 - 4);
      if (Math.hypot(a.x - t.x, a.z - t.z) > NEAR_RADIUS_M) out.push([a, t]);
    }
    return out;
  }

  it('hides most enemies from most places — the culling has something to cull', () => {
    const pairs = randomPairs(2000);
    const seen = pairs.filter(([a, t]) => relevant(ctx(0, false, world), a, t)).length / pairs.length;
    expect(seen).toBeGreaterThan(0.02);
    expect(seen).toBeLessThan(0.6);
  });

  it('only ever adds bodies when it looks ahead, never removes one', () => {
    for (const [a, t] of randomPairs(2000)) {
      if (relevant(ctx(0, false, world), a, t)) expect(relevant(ctx(0.3, false, world), a, t)).toBe(true);
    }
  });
});
