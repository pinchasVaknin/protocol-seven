import { describe, expect, it } from 'vitest';
import { ColliderSet } from '../world/ColliderSet';
import { CollisionWorld } from '../world/CollisionWorld';
import { NavGrid } from '../world/Navmesh';
import type { CoverPoint } from '../world/maps/types';
import { CoverIndex, derivedCapFor, type FiringQuery } from './Cover';
import { Perception } from './Perception';

/**
 * Cover points, validated and scored — pinned.
 *
 * The definition of cover lives here, and it is not "near an object": **a cover point is cover
 * only if the threat cannot see the body that would be standing in it.** That is one raycast
 * per candidate, from the threat's eye to the pose the bot would adopt, and a candidate whose
 * line is clear is discarded no matter how close to a crate it is. Three tests below are that
 * one rule, because it is the only test that cannot be fooled by geometry the map author did
 * not think about.
 *
 * The rest is the two things that make selection not look blind: the cover has to be oriented
 * *against* the threat rather than merely near it, and occupancy has to be tracked so two bots
 * do not pile into the same 0.6 m spot.
 */

const BOUNDS = { min: { x: -40, y: -8, z: -40 }, max: { x: 40, y: 16, z: 40 } };

/**
 * A flat single-layer navmesh, 32 x 32 at one metre, origin at `(0, 0)`.
 *
 * Written by hand rather than baked: `CoverIndex` asks a grid four questions — which cell is at
 * a position, and that cell's centre and height — and nothing about links, so a bake would make
 * every test here depend on a map and on unit A5's correctness.
 */
function navGrid(dim = 32): NavGrid {
  const grid = new NavGrid(1, 0, 0, dim, dim, 1, {
    cells: dim * dim,
    walkable: 0,
    pruned: 0,
    links: 0,
    bakeMs: 0,
    stacked: 0,
    climbLinks: 0,
  });
  for (let i = 0; i < dim * dim; i++) {
    grid.walkable[i] = 1;
    grid.height[i] = 0;
    grid.normalY[i] = 1;
  }
  grid.stats.walkable = dim * dim;
  return grid;
}

/** A world with a floor at y = 0, plus whatever the test puts in it. */
function world(...boxes: ReadonlyArray<readonly [number, number, number, number, number, number]>) {
  const set = new ColliderSet(boxes.length + 2);
  set.add({ x: 16, y: -0.5, z: 16 }, { x: 80, y: 1, z: 80 }, 0, 0, 0, 'floor');
  for (const [x, y, z, sx, sy, sz] of boxes) {
    set.add({ x, y, z }, { x: sx, y: sy, z: sz }, 0, 0, 0, 'concrete');
  }
  return new CollisionWorld(set, BOUNDS, 4);
}

/** An authored cover point at `(x, y, z)` facing `facingYaw`. */
function point(
  x: number,
  z: number,
  facingYaw = 0,
  height: CoverPoint['height'] = 'high',
  y = 0,
): CoverPoint {
  return { position: { x, y, z }, facingYaw, height };
}

describe('the index built at load', () => {
  it('keeps the points the navmesh accepts, snapped to their cell', () => {
    const index = new CoverIndex([point(4.3, 6.8), point(10.1, 2.2)], navGrid());
    expect(index.count).toBe(2);
    expect(index.rejected).toBe(0);
    // Snapped to the cell centre, which is where a bot would actually stand.
    expect(index.slots[0]?.x).toBe(4.5);
    expect(index.slots[0]?.z).toBe(6.5);
    expect(index.slots[0]?.y).toBe(0);
    expect(index.slots[0]?.cellIndex).toBeGreaterThanOrEqual(0);
    expect(index.slots[0]?.occupantId).toBe(-1);
  });

  it('reports the ones it rejected, so bad map data is visible', () => {
    const index = new CoverIndex([point(4, 4), point(900, 900), point(-50, -50)], navGrid());
    expect(index.count).toBe(1);
    expect(index.rejected).toBe(2);
  });

  it('keeps each point facing and height', () => {
    const index = new CoverIndex([point(4, 4, 1.25, 'low')], navGrid());
    expect(index.slots[0]?.facingYaw).toBe(1.25);
    expect(index.slots[0]?.height).toBe('low');
  });
});

describe('occupancy', () => {
  it('is nobody until a bot claims a slot', () => {
    const index = new CoverIndex([point(4, 4), point(6, 6)], navGrid());
    expect(index.occupiedCount).toBe(0);
    index.claim(0, 7);
    expect(index.occupiedCount).toBe(1);
    expect(index.slots[0]?.occupantId).toBe(7);
  });

  it('moves a bot rather than letting it hold two slots at once', () => {
    const index = new CoverIndex([point(4, 4), point(6, 6)], navGrid());
    index.claim(0, 7);
    index.claim(1, 7);
    expect(index.occupiedCount).toBe(1);
    expect(index.slots[0]?.occupantId).toBe(-1);
    expect(index.slots[1]?.occupantId).toBe(7);
  });

  it('drops a bot claim on request, and everybody on a reset', () => {
    const index = new CoverIndex([point(4, 4), point(6, 6)], navGrid());
    index.claim(0, 7);
    index.claim(1, 8);
    index.release(7);
    expect(index.slots[0]?.occupantId).toBe(-1);
    expect(index.slots[1]?.occupantId).toBe(8);
    index.releaseAll();
    expect(index.occupiedCount).toBe(0);
  });

  it('ignores a claim on a slot that does not exist', () => {
    const index = new CoverIndex([point(4, 4)], navGrid());
    index.claim(99, 7);
    expect(index.occupiedCount).toBe(0);
  });
});

describe('what counts as cover', () => {
  /**
   * A threat at `(16, 1.6, 4)` looking up the z axis, and a candidate at `(16, z)`.
   *
   * The wall is between them when it is asked for, so the one test that matters — standing
   * here, can the threat see me — can be run both ways with nothing else changing.
   */
  function arena(walled: boolean, facingYaw = 0): { index: CoverIndex; perception: Perception } {
    const cw = walled ? world([16, 1.5, 12, 8, 3, 0.6]) : world();
    return {
      index: new CoverIndex([point(16, 16, facingYaw)], navGrid()),
      perception: new Perception(cw),
    };
  }

  it('is a point whose line the threat cannot hold', () => {
    const { index, perception } = arena(true);
    expect(index.select(1, 16, 0, 18, 16, 1.6, 4, 20, perception)).toBe(0);
  });

  it('is not a point in the open, however near the bot it is', () => {
    const { index, perception } = arena(false);
    // The same candidate, the same distance, and nothing in the way: refused.
    expect(index.select(1, 16, 0, 18, 16, 1.6, 4, 20, perception)).toBe(-1);
  });

  it('is not a point whose cover faces the wrong way', () => {
    // Facing yaw pi looks up +Z, away from a threat that is down -Z of the slot.
    const { index, perception } = arena(true, Math.PI);
    expect(index.select(1, 16, 0, 18, 16, 1.6, 4, 20, perception)).toBe(-1);
  });

  it('is not a point the bot is standing almost on top of the threat in', () => {
    const cw = world([16, 1.5, 12, 8, 3, 0.6]);
    const index = new CoverIndex([point(16, 16)], navGrid());
    const perception = new Perception(cw);
    // Threat a metre from the slot: inside the 1.5 m floor, so the slot is no use.
    expect(index.select(1, 16, 0, 18, 16, 1.6, 15.5, 20, perception)).toBe(-1);
  });

  it('is nothing at all when no candidate is within range', () => {
    const { index, perception } = arena(true);
    expect(index.select(1, 0, 0, 0, 16, 1.6, 4, 2, perception)).toBe(-1);
  });

  it('tests a low point crouched and a high one standing', () => {
    // A wall 1.1 m tall, a third of the way along: the threat eye is at 1.6, so the line to a
    // crouched torso at 0.77 passes 1.05 m up at the wall and the line to a standing one at
    // 1.26 passes 1.37 — this hides the first and not the second.
    const cw = world([16, 0.55, 12, 8, 1.1, 0.6]);
    const perception = new Perception(cw);
    const low = new CoverIndex([point(16, 16, 0, 'low')], navGrid());
    const high = new CoverIndex([point(16, 16, 0, 'high')], navGrid());
    expect(low.select(1, 16, 0, 18, 16, 1.6, 4, 20, perception)).toBe(0);
    expect(high.select(1, 16, 0, 18, 16, 1.6, 4, 20, perception)).toBe(-1);
  });
});

describe('choosing between several', () => {
  /** Four candidates behind one long wall, at increasing distance from the bot. */
  function row(): { index: CoverIndex; perception: Perception } {
    const points = [point(16, 16), point(16, 18), point(16, 20), point(16, 24)];
    return {
      index: new CoverIndex(points, navGrid()),
      perception: new Perception(world([16, 1.5, 12, 8, 3, 0.6])),
    };
  }

  it('takes the one nearest the bot, all else equal', () => {
    const { index, perception } = row();
    expect(index.select(1, 16, 0, 16, 16, 1.6, 4, 30, perception)).toBe(0);
    // Standing further up the row, the nearest is a different slot.
    expect(index.select(1, 16, 0, 24, 16, 1.6, 4, 30, perception)).toBe(3);
  });

  it('skips a slot another bot has already claimed', () => {
    const { index, perception } = row();
    index.claim(0, 9);
    expect(index.select(1, 16, 0, 16, 16, 1.6, 4, 30, perception)).toBe(1);
  });

  it('still offers a bot the slot it is itself standing in', () => {
    const { index, perception } = row();
    index.claim(0, 1);
    expect(index.select(1, 16, 0, 16, 16, 1.6, 4, 30, perception)).toBe(0);
  });

  it('refuses a slot on another level, however close in plan', () => {
    const grid = navGrid();
    const index = new CoverIndex([point(16, 16)], grid);
    const perception = new Perception(world([16, 1.5, 12, 8, 3, 0.6]));
    // The bot is four metres below the slot: another floor, not "two metres away".
    expect(index.select(1, 16, -4, 18, 16, 1.6, 4, 20, perception)).toBe(-1);
  });

  it('scores more candidates than it can hold and still answers', () => {
    // Thirty-two candidates against a cap of sixteen: the nearest few are scored and the rest
    // are not scored at all, so the answer must still be one of the near ones.
    const points: CoverPoint[] = [];
    for (let i = 0; i < 32; i++) points.push(point(16, 14 + i * 0.5));
    const index = new CoverIndex(points, navGrid());
    const perception = new Perception(world([16, 1.5, 12, 8, 3, 0.6]));
    const chosen = index.select(1, 16, 0, 14, 16, 1.6, 4, 40, perception);
    expect(chosen).toBeGreaterThanOrEqual(0);
    const slot = index.slots[chosen];
    expect(slot).toBeDefined();
    expect(Math.abs((slot?.z ?? 0) - 14)).toBeLessThan(10);
  });
});

describe('the peek beside a slot', () => {
  it('is lateral, along the cover own face', () => {
    const index = new CoverIndex([point(16, 16, 0)], navGrid());
    // Facing yaw 0 protects from -Z, so the lateral axis is x.
    expect(index.peekOffsetX(0, 1)).toBeCloseTo(1, 9);
    expect(Math.abs(index.peekOffsetZ(0, 1))).toBeLessThan(1e-9);
  });

  it('turns with the cover', () => {
    const index = new CoverIndex([point(16, 16, Math.PI * 0.5)], navGrid());
    expect(Math.abs(index.peekOffsetX(0, 1))).toBeLessThan(1e-9);
    expect(index.peekOffsetZ(0, 1)).toBeCloseTo(-1, 9);
  });

  it('leans either way, and nowhere for a slot that does not exist', () => {
    const index = new CoverIndex([point(16, 16, 0)], navGrid());
    expect(index.peekOffsetX(0, -1)).toBeCloseTo(-1, 9);
    expect(index.peekOffsetX(5, 1)).toBe(0);
    expect(index.peekOffsetZ(5, 1)).toBe(0);
  });
});
describe('cover a bot can shoot from (bot AI plan, S5)', () => {
  /** The query record the brain owns, filled for one `selectFiring` call. */
  function query(over: Partial<FiringQuery> = {}): FiringQuery {
    return {
      botId: 1,
      x: 16,
      y: 0,
      z: 18,
      tx: 16,
      ty: 1.6,
      tz: 4,
      maxRange: 20,
      preferredRange: 12,
      ...over,
    };
  }

  /**
   * One candidate at `(16.5, 16.5)` and a threat twelve metres down -Z of it.
   *
   * `wallWidth` is the whole point: a wall as wide as the arena hides the bot and its peek
   * alike, while a narrow one hides the torso at the slot and lets the lean-out see past it.
   */
  function arena(wallWidth: number, height: CoverPoint['height'] = 'high') {
    return {
      index: new CoverIndex([point(16, 16, 0, height)], navGrid()),
      perception: new Perception(world([16, 1.5, 12, wallWidth, 3, 0.6])),
    };
  }

  it('refuses a slot with no line to lean out of, which `select` would have taken', () => {
    const { index, perception } = arena(8);
    expect(index.select(1, 16, 0, 18, 16, 1.6, 4, 20, perception)).toBe(0);
    expect(index.selectFiring(query(), perception)).toBe(-1);
  });

  it('takes the same slot once the lean-out can see past the cover', () => {
    const { index, perception } = arena(0.8);
    expect(index.selectFiring(query(), perception)).toBe(0);
  });

  it('lets a low slot stand up and shoot over its own cover', () => {
    // A low wall on the slot's own line, with a pillar either side of the lean-out: the only
    // way to see the threat from here is to stand up, which `low` cover allows.
    const perception = new Perception(
      world([16, 0.55, 12, 1.2, 1.1, 0.6], [17, 1.5, 12, 1.2, 3, 0.6], [15, 1.5, 12, 1.6, 3, 0.6]),
    );
    const low = new CoverIndex([point(16, 16, 0, 'low')], navGrid());
    const high = new CoverIndex([point(16, 16, 0, 'high')], navGrid());
    expect(low.selectFiring(query(), perception)).toBe(0);
    // The same place as high cover is not cover at all: a standing torso is over the wall.
    expect(high.selectFiring(query(), perception)).toBe(-1);
  });

  it('remembers which side of the cover had the line (S5 repair)', () => {
    // A sight test that answers by x alone: only a lean to the left of the slot can see the
    // threat. Written as a stand-in rather than as geometry because the question here is what
    // the index *records*, and a hand-built arena answers both sides at once.
    const index = new CoverIndex([point(16, 16, 0)], navGrid());
    // The slot sits at the centre of the cell the point fell in, so the sides are measured
    // from there rather than from the point as written.
    const at = index.slots[0]?.x ?? 16;
    const leftOnly = {
      clearLine: (_ax: number, _ay: number, _az: number, bx: number) => bx < at - 0.5,
    } as unknown as Perception;
    expect(index.selectFiring(query(), leftOnly)).toBe(0);
    expect(index.peekSide(0), 'the side that had the line, not the first one tried').toBe(-1);

    // And the mirror image, so the recording is not simply a constant.
    const mirror = new CoverIndex([point(16, 16, 0)], navGrid());
    const rightOnly = {
      clearLine: (_ax: number, _ay: number, _az: number, bx: number) => bx > at + 0.5,
    } as unknown as Perception;
    expect(mirror.selectFiring(query(), rightOnly)).toBe(0);
    expect(mirror.peekSide(0)).toBe(1);
  });

  it('remembers no side when the way to see is over the top (S5 repair)', () => {
    const perception = new Perception(
      world([16, 0.55, 12, 1.2, 1.1, 0.6], [17, 1.5, 12, 1.2, 3, 0.6], [15, 1.5, 12, 1.6, 3, 0.6]),
    );
    const low = new CoverIndex([point(16, 16, 0, 'low')], navGrid());
    expect(low.selectFiring(query(), perception)).toBe(0);
    expect(low.peekSide(0), 'standing up is not a side to lean').toBe(0);
    // And a slot nobody has asked about has no side either.
    expect(new CoverIndex([point(16, 16, 0)], navGrid()).peekSide(0)).toBe(0);
  });

  it('forgets the side it recorded when the slot stops having one (S5 repair)', () => {
    const index = new CoverIndex([point(16, 16, 0, 'low')], navGrid());
    const at = index.slots[0]?.x ?? 16;
    const leftOnly = {
      clearLine: (_ax: number, _ay: number, _az: number, bx: number) => bx < at - 0.5,
    } as unknown as Perception;
    expect(index.selectFiring(query(), leftOnly)).toBe(0);
    expect(index.peekSide(0)).toBe(-1);

    // The threat moves, and now the only line is over the top of the low cover. The slot is
    // still worth taking, and the side it used to have must not be left lying there.
    // Clear only straight over the cover and only at standing eye height: a crouched torso
    // behind it is still hidden, which is what makes it cover and a firing position at once.
    const overTheTop = {
      clearLine: (_ax: number, _ay: number, _az: number, bx: number, by: number) =>
        Math.abs(bx - at) < 0.1 && by > 1.4,
    } as unknown as Perception;
    expect(index.selectFiring(query(), overTheTop)).toBe(0);
    expect(index.peekSide(0), 'the stale side would send it round the wrong edge').toBe(0);
  });

  it('refuses a slot that is too close to the threat to fight from', () => {
    // The wall is right beside the slot, so the lean-out sees past it at any range: the only
    // thing left to refuse the near case with is the six-metre floor.
    const index = new CoverIndex([point(16, 16, 0)], navGrid());
    const perception = new Perception(world([16, 1.5, 15.9, 1.2, 3, 0.6]));
    expect(index.selectFiring(query({ tz: 11, z: 18 }), perception)).toBe(-1);
    expect(index.selectFiring(query({ tz: 9, z: 18 }), perception)).toBe(0);
  });

  it('prefers the slot at the range the weapon wants to fight from', () => {
    // Two slots the same distance from the bot, 12.5 m and 17.5 m from the threat.
    const index = new CoverIndex([point(16, 16, 0), point(16, 21, 0)], navGrid());
    const perception = new Perception(world([16, 1.5, 12, 0.8, 3, 0.6]));
    const at = { x: 16, y: 0, z: 19, maxRange: 10 };
    expect(index.selectFiring(query({ ...at, preferredRange: 8 }), perception)).toBe(0);
    expect(index.selectFiring(query({ ...at, preferredRange: 18 }), perception)).toBe(1);
  });

  it('answers -1 when nothing is in range at all', () => {
    const { index, perception } = arena(0.8);
    expect(index.selectFiring(query({ x: 0, z: 0, maxRange: 2 }), perception)).toBe(-1);
  });

  it('says whether the threat can see the torso a slot would present', () => {
    // The 1.1 m wall again: it hides a crouched torso at 0.77 and not a standing one at 1.26.
    const perception = new Perception(world([16, 0.55, 12, 8, 1.1, 0.6]));
    const low = new CoverIndex([point(16, 16, 0, 'low')], navGrid());
    const high = new CoverIndex([point(16, 16, 0, 'high')], navGrid());
    expect(low.protects(0, 16, 1.6, 4, perception)).toBe(true);
    expect(high.protects(0, 16, 1.6, 4, perception)).toBe(false);
    // And a threat that has walked around the wall is not protected against either.
    expect(low.protects(0, 16, 1.6, 20, perception)).toBe(false);
    expect(low.protects(99, 16, 1.6, 4, perception)).toBe(false);
  });
});

describe('cover derived from the walls (bot AI plan, S5c-B)', () => {
  /** An index with two authored points, and a bot holding the first of them. */
  function authored() {
    const index = new CoverIndex([point(4, 4), point(6, 6)], navGrid());
    index.claim(0, 7);
    return index;
  }

  it('appends at the end, so an index a bot is holding still means what it did', () => {
    const index = authored();
    const before = index.count;
    expect(index.add(10.5, 0, 10.5, 0, 'high', 0)).toBe(true);
    expect(index.count).toBe(before + 1);
    // The authored two are untouched, occupant and all.
    expect(index.slots[0]?.occupantId).toBe(7);
    expect(index.slots[0]?.x).toBe(4.5);
    expect(index.slots[1]?.x).toBe(6.5);
    const added = index.slots[before];
    expect([added?.x, added?.z, added?.height, added?.occupantId]).toEqual([10.5, 10.5, 'high', -1]);
  });

  it('refuses a candidate too near an authored slot, and one too near another derived slot', () => {
    const index = authored();
    // 1.1 m from the authored slot at (4.5, 4.5): inside the 1.2 m skirt.
    expect(index.add(5.3, 0, 5.2, 0, 'high', 0)).toBe(false);
    expect(index.add(10.5, 0, 10.5, 0, 'high', 0)).toBe(true);
    // 1.4 m from the one just added: inside the 1.5 m skirt derived slots keep from each other.
    expect(index.add(11.5, 0, 11.5, 0, 'high', 0)).toBe(false);
    expect(index.add(12.5, 0, 12.5, 0, 'high', 0)).toBe(true);
    expect(index.derived).toBe(2);
  });

  it('lets two levels of the same column both be cover', () => {
    const index = authored();
    expect(index.add(10.5, 0, 10.5, 0, 'high', 0)).toBe(true);
    // Straight above, which is another floor rather than the same spot.
    expect(index.add(10.5, 4, 10.5, 0, 'high', 0)).toBe(true);
  });

  it('stops at the cap', () => {
    const index = new CoverIndex([], navGrid(64));
    let taken = 0;
    for (let i = 0; i < 400; i++) {
      // Two metres apart along a line, so spacing never refuses one.
      if (index.add(1 + i * 2, 0, 1, 0, 'high', 0)) taken++;
    }
    expect(taken).toBe(260);
    expect(index.derived).toBe(260);
    expect(index.count).toBe(260);
  });
});

describe('how many derived slots a map keeps', () => {
  it('is what Foundry was tuned with unless the map asks to spread', () => {
    const nav = navGrid();
    expect(derivedCapFor(nav, false)).toBe(260);
  });

  it('rises with the walkable ground once it does, and never below the tuned number', () => {
    const nav = navGrid();
    // This fixture is tiny, so the area it holds asks for fewer than the tuned number and
    // gets the tuned number: spreading a small map is not a reason to index less of it.
    expect(derivedCapFor(nav, true)).toBe(260);
  });
});
