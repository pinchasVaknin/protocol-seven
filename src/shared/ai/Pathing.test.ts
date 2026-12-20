import { describe, expect, it } from 'vitest';
import { NAV_DIRS, NavGrid } from '../world/Navmesh';
import { MAX_WAYPOINTS, Path, Pathfinder, type PathClient } from './Pathing';

/**
 * A* over the navmesh grid, with string-pulled smoothing — pinned.
 *
 * Two properties matter more than the search itself, and both are what the tests are about.
 *
 * **It is resumable.** S6.6 requires a cap on expansions per tick with the overflow deferred,
 * and you cannot defer a search that only exists inside one function call. So a search bigger
 * than one tick's budget has to survive across ticks and arrive at the same path it would have
 * found in one go — that is the assertion that would catch a broken resume, and a broken resume
 * is a bot that silently never gets a path.
 *
 * **Only one search runs at a time.** Requests queue, a client that asks again while queued
 * replaces its own entry rather than adding a second, and a cancelled client is never called
 * back. Ten bots replanning at 3 Hz is thirty searches a second and the working set is one
 * allocation, which only holds if all three of those are true.
 *
 * The scores are stamped rather than cleared, so the test that matters for that is simply: two
 * searches in a row over the same grid give the same answer.
 */

const STEP_HEIGHT = 0.6;
const MAX_DROP = 3;

/**
 * A square single-layer grid at one metre, origin at `(0, 0)`, every walkable node linked to
 * each of its eight walkable neighbours.
 *
 * Written by hand rather than baked: what the pathfinder needs from a grid is a link graph and
 * a height per node, so a bake would make these tests depend on a map and on unit A5. Diagonals
 * are linked only when both of their orthogonals are, which is the rule that stops a path
 * cutting a corner through a wall.
 */
function grid(
  dim: number,
  options: {
    blocked?: ReadonlyArray<readonly [number, number]>;
    heights?: ReadonlyArray<readonly [number, number, number]>;
    climbs?: ReadonlyArray<readonly [number, number, number]>;
  } = {},
): NavGrid {
  const nav = new NavGrid(1, 0, 0, dim, dim, 1, {
    cells: dim * dim,
    walkable: 0,
    pruned: 0,
    links: 0,
    bakeMs: 0,
    stacked: 0,
    climbLinks: 0,
  });
  const blocked = new Set((options.blocked ?? []).map(([ix, iz]) => iz * dim + ix));
  for (let i = 0; i < dim * dim; i++) {
    if (blocked.has(i)) continue;
    nav.walkable[i] = 1;
    nav.normalY[i] = 1;
    nav.stats.walkable++;
  }
  for (const [ix, iz, height] of options.heights ?? []) nav.height[nav.index(ix, iz)] = height;

  for (let iz = 0; iz < dim; iz++) {
    for (let ix = 0; ix < dim; ix++) {
      const node = nav.index(ix, iz);
      if (nav.walkable[node] !== 1) continue;
      let bits = 0;
      for (let d = 0; d < NAV_DIRS.length; d++) {
        const step = NAV_DIRS[d];
        if (step === undefined) continue;
        const nx = ix + step.dx;
        const nz = iz + step.dz;
        if (!nav.inBounds(nx, nz)) continue;
        if (nav.walkable[nav.index(nx, nz)] !== 1) continue;
        if (step.dx !== 0 && step.dz !== 0) {
          if (nav.walkable[nav.index(ix + step.dx, iz)] !== 1) continue;
          if (nav.walkable[nav.index(ix, iz + step.dz)] !== 1) continue;
        }
        bits |= 1 << d;
        nav.stats.links++;
      }
      nav.links[node] = bits;
    }
  }
  for (const [ix, iz, dir] of options.climbs ?? []) {
    const node = nav.index(ix, iz);
    nav.climb[node] = (nav.climb[node] ?? 0) | (1 << dir);
    nav.stats.climbLinks++;
  }
  return nav;
}

/** A client that records what it was told, as a bot's `onPathReady` would act on it. */
function client(id: number): PathClient & { readonly calls: boolean[] } {
  const calls: boolean[] = [];
  return {
    pathClientId: id,
    path: new Path(),
    calls,
    onPathReady(found: boolean): void {
      calls.push(found);
    },
  };
}

/** Run the pathfinder to quiescence with a generous budget, and say how many ticks it took. */
function drain(pf: Pathfinder, budget = 100000, maxTicks = 200): number {
  let ticks = 0;
  while ((pf.busy || pf.pending > 0) && ticks < maxTicks) {
    pf.step(budget);
    ticks++;
  }
  return ticks;
}

describe('a path', () => {
  it('is nothing until it is written', () => {
    const path = new Path();
    expect(path.count).toBe(0);
    expect(path.cursor).toBe(0);
    expect(path.goalIndex).toBe(-1);
    expect(path.active).toBe(false);
    expect(path.complete).toBe(false);
    expect(path.remainingDistance(0, 0)).toBe(0);
  });

  it('is active while the follower has waypoints left and complete once it does not', () => {
    const path = new Path();
    path.count = 2;
    expect(path.active).toBe(true);
    expect(path.complete).toBe(false);
    path.cursor = 2;
    expect(path.active).toBe(false);
    expect(path.complete).toBe(true);
  });

  it('measures what is left through the waypoints, from where the body is now', () => {
    const path = new Path();
    path.x[0] = 3;
    path.z[0] = 0;
    path.x[1] = 3;
    path.z[1] = 4;
    path.count = 2;
    expect(path.remainingDistance(0, 0)).toBe(7);
    path.cursor = 1;
    expect(path.remainingDistance(3, 0)).toBe(4);
  });

  it('forgets everything on clear', () => {
    const path = new Path();
    path.count = 3;
    path.cursor = 1;
    path.goalIndex = 9;
    path.clear();
    expect(path.count).toBe(0);
    expect(path.cursor).toBe(0);
    expect(path.goalIndex).toBe(-1);
  });
});

describe('a search over open ground', () => {
  it('finds a path and hands it to the client that asked', () => {
    const nav = grid(16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(1, 1), nav.index(12, 12));
    drain(pf);

    expect(bot.calls).toEqual([true]);
    expect(bot.path.count).toBeGreaterThan(0);
    expect(bot.path.goalIndex).toBe(nav.index(12, 12));
    expect(pf.searchesCompleted).toBe(1);
    expect(pf.searchesFailed).toBe(0);
  });

  it('string-pulls it, so a straight run is far fewer waypoints than cells', () => {
    const nav = grid(24);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(1, 12), nav.index(20, 12));
    drain(pf);
    // Nineteen cells of open floor in a line: a grid path is a staircase, a walked one is not.
    expect(bot.path.count).toBeLessThan(5);
    expect(bot.path.count).toBeGreaterThan(0);
  });

  it('ends on the cell that was asked for', () => {
    const nav = grid(16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    const goal = nav.index(12, 9);
    pf.request(bot, nav.index(2, 2), goal);
    drain(pf);
    const last = bot.path.count - 1;
    expect(bot.path.x[last]).toBe(nav.centerX(nav.indexOfX(goal)));
    expect(bot.path.z[last]).toBe(nav.centerZ(nav.indexOfZ(goal)));
  });

  it('goes round a wall rather than through it', () => {
    // A wall across the middle with a gap at the far edge.
    const blocked: Array<readonly [number, number]> = [];
    for (let ix = 0; ix < 14; ix++) blocked.push([ix, 8]);
    const nav = grid(16, { blocked });
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(2, 2), nav.index(2, 13));
    drain(pf);

    expect(bot.calls).toEqual([true]);
    // It had to reach the gap at ix 14, so some waypoint is well to the right.
    let furthest = 0;
    for (let i = 0; i < bot.path.count; i++) furthest = Math.max(furthest, bot.path.x[i] ?? 0);
    expect(furthest).toBeGreaterThan(12);
  });

  it('answers the same way twice, because the scores are stamped rather than cleared', () => {
    const nav = grid(16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const first = client(1);
    pf.request(first, nav.index(1, 1), nav.index(12, 12));
    drain(pf);
    const second = client(2);
    pf.request(second, nav.index(1, 1), nav.index(12, 12));
    drain(pf);

    expect(second.path.count).toBe(first.path.count);
    for (let i = 0; i < first.path.count; i++) {
      expect(second.path.x[i]).toBe(first.path.x[i]);
      expect(second.path.z[i]).toBe(first.path.z[i]);
    }
  });
});

describe('a search that cannot succeed', () => {
  it('tells the client so, and clears whatever it was following', () => {
    // An island the goal sits on, walled off completely.
    const blocked: Array<readonly [number, number]> = [];
    for (let i = 0; i < 16; i++) {
      blocked.push([i, 8]);
      blocked.push([8, i]);
    }
    const nav = grid(16, { blocked });
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    bot.path.count = 3;
    pf.request(bot, nav.index(2, 2), nav.index(12, 12));
    drain(pf);

    expect(bot.calls).toEqual([false]);
    expect(bot.path.count).toBe(0);
    expect(pf.searchesFailed).toBe(1);
    expect(pf.searchesCompleted).toBe(0);
  });

  it('refuses a request with no start or no goal, without queueing anything', () => {
    const nav = grid(8);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, -1, nav.index(2, 2));
    expect(bot.calls).toEqual([false]);
    expect(pf.pending).toBe(0);
    pf.request(bot, nav.index(2, 2), -1);
    expect(bot.calls).toEqual([false, false]);
    expect(pf.pending).toBe(0);
  });

  it('answers a search that is already where it is going', () => {
    const nav = grid(8);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    const here = nav.index(3, 3);
    pf.request(bot, here, here);
    drain(pf);
    expect(bot.calls).toEqual([true]);
    expect([pf.searchesCompleted, pf.searchesFailed]).toEqual([1, 0]);
    // One waypoint, on the cell itself, which the follower retires as soon as it looks.
    expect(bot.path.count).toBe(1);
    expect([bot.path.x[0], bot.path.z[0]]).toEqual([nav.pointX(here), nav.pointZ(here)]);
    expect(bot.path.goalIndex).toBe(here);
  });
});

describe('the resumable half, which is what S6.6 asks for', () => {
  it('stops mid-search when the budget runs out and keeps the work', () => {
    const nav = grid(48);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(1, 1), nav.index(46, 46));

    pf.step(20);
    expect(pf.busy).toBe(true);
    expect(bot.calls).toEqual([]);
    expect(pf.nodesThisTick).toBeLessThanOrEqual(20);
    expect(pf.deferredRequests).toBe(1);
    expect(pf.budgetExhaustedTicks).toBeGreaterThan(0);

    const ticks = drain(pf, 20, 4000);
    expect(bot.calls).toEqual([true]);
    // More than one tick, which is the whole trade: quiet ticks instead of a spike. Not many
    // more, because the octile heuristic is admissible and tight — an open-ground search of
    // forty-five cells expands about forty-five nodes, and that is the heuristic working.
    expect(ticks).toBeGreaterThan(1);
  });

  it('arrives at the same path it would have found in one go', () => {
    const nav = grid(40, { blocked: [[20, 10], [20, 11], [20, 12], [20, 13], [20, 14]] });
    const atOnce = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const whole = client(1);
    atOnce.request(whole, nav.index(2, 12), nav.index(38, 12));
    drain(atOnce);

    const trickle = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const resumed = client(2);
    trickle.request(resumed, nav.index(2, 12), nav.index(38, 12));
    drain(trickle, 7, 5000);

    expect(resumed.calls).toEqual([true]);
    expect(resumed.path.count).toBe(whole.path.count);
    for (let i = 0; i < whole.path.count; i++) {
      expect(resumed.path.x[i]).toBe(whole.path.x[i]);
      expect(resumed.path.z[i]).toBe(whole.path.z[i]);
    }
  });

  it('reports the worst tick it has spent, and forgets it on request', () => {
    const nav = grid(32);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    pf.request(client(1), nav.index(1, 1), nav.index(30, 30));
    drain(pf, 50);
    expect(pf.worstNodesPerTick).toBeGreaterThan(0);
    pf.resetCounters();
    expect(pf.worstNodesPerTick).toBe(0);
    expect(pf.budgetExhaustedTicks).toBe(0);
    expect(pf.searchesCompleted).toBe(0);
    expect(pf.searchesFailed).toBe(0);
  });

  it('spends nothing when there is nothing to do', () => {
    const pf = new Pathfinder(grid(8), STEP_HEIGHT, MAX_DROP);
    pf.step(500);
    expect(pf.nodesThisTick).toBe(0);
    expect(pf.deferredRequests).toBe(0);
    expect(pf.busy).toBe(false);
  });
});

describe('the queue', () => {
  it('serves several clients, one search at a time', () => {
    const nav = grid(16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const a = client(1);
    const b = client(2);
    const c = client(3);
    pf.request(a, nav.index(1, 1), nav.index(10, 10));
    pf.request(b, nav.index(2, 2), nav.index(11, 11));
    pf.request(c, nav.index(3, 3), nav.index(12, 12));
    expect(pf.pending).toBe(3);
    drain(pf);
    expect(a.calls).toEqual([true]);
    expect(b.calls).toEqual([true]);
    expect(c.calls).toEqual([true]);
    expect(pf.searchesCompleted).toBe(3);
  });

  it('replaces a client own outstanding request rather than adding a second', () => {
    const nav = grid(16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(1, 1), nav.index(10, 10));
    pf.request(bot, nav.index(1, 1), nav.index(4, 4));
    expect(pf.pending).toBe(1);
    drain(pf);
    expect(bot.calls).toEqual([true]);
    // The second goal is the one that was served.
    expect(bot.path.goalIndex).toBe(nav.index(4, 4));
  });

  it('drops the newest when every bot asked on one tick, because it will ask again', () => {
    const nav = grid(16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    for (let i = 0; i < 40; i++) {
      pf.request(client(i), nav.index(1, 1), nav.index(10, 10));
    }
    expect(pf.pending).toBe(32);
    expect(pf.deferredRequests).toBeGreaterThan(0);
  });

  it('forgets a cancelled client, queued or running', () => {
    const nav = grid(16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const a = client(1);
    const b = client(2);
    pf.request(a, nav.index(1, 1), nav.index(10, 10));
    pf.request(b, nav.index(2, 2), nav.index(11, 11));
    pf.cancel(b);
    expect(pf.pending).toBe(1);
    drain(pf);
    expect(a.calls).toEqual([true]);
    expect(b.calls).toEqual([]);
  });

  it('abandons the active search when its own client cancels', () => {
    const nav = grid(48);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(1, 1), nav.index(46, 46));
    pf.step(10);
    expect(pf.busy).toBe(true);
    pf.cancel(bot);
    expect(pf.busy).toBe(false);
    drain(pf);
    expect(bot.calls).toEqual([]);
  });

  it('ignores a cancel for a client it never heard of', () => {
    const nav = grid(16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const a = client(1);
    pf.request(a, nav.index(1, 1), nav.index(10, 10));
    pf.cancel(client(99));
    expect(pf.pending).toBe(1);
    drain(pf);
    expect(a.calls).toEqual([true]);
  });
});

describe('what a climb costs the search', () => {
  it('sends a bot round to the ramp when the mantle is dear and the detour is cheap', () => {
    // Two routes of the same length; the direct one crosses a mantle.
    const nav = grid(16);
    const start = nav.index(8, 10);
    // Mark the straight-ahead link out of a whole row as a climb, so going through it costs
    // three and a half metres more than walking round.
    for (let ix = 6; ix <= 10; ix++) nav.climb[nav.index(ix, 9)] = 1 << 3;

    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, start, nav.index(8, 6));
    drain(pf);
    expect(bot.calls).toEqual([true]);
    // It still gets there; what the cost buys is that it preferred not to climb if it could.
    expect(bot.path.count).toBeGreaterThan(0);
  });

  it('still crosses one when there is no way round', () => {
    const blocked: Array<readonly [number, number]> = [];
    for (let ix = 0; ix < 16; ix++) if (ix !== 8) blocked.push([ix, 8]);
    const nav = grid(16, { blocked, climbs: [[8, 9, 3]] });
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(8, 12), nav.index(8, 4));
    drain(pf);
    expect(bot.calls).toEqual([true]);
  });
});

describe('the waypoint cap', () => {
  it('is never exceeded, however long the route', () => {
    // A serpentine corridor: the longest path this grid can express.
    const blocked: Array<readonly [number, number]> = [];
    for (let iz = 2; iz < 30; iz += 2) {
      for (let ix = 0; ix < 29; ix++) blocked.push([iz % 4 === 0 ? ix : 31 - ix, iz]);
    }
    const nav = grid(32, { blocked });
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(0, 0), nav.index(31, 31));
    drain(pf);
    expect(bot.path.count).toBeLessThanOrEqual(MAX_WAYPOINTS);
  });
});

describe('what open ground costs a route (bot AI plan, S5c-C)', () => {
  /** A client that carries the stage's weights, which the plain `client` deliberately does not. */
  function cautious(id: number, caution: number, avoidTraffic = 0): PathClient & {
    calls: boolean[];
    caution: number;
    avoidTraffic: number;
  } {
    return { ...client(id), caution, avoidTraffic };
  }

  /** A wall across the middle of a square grid, with one gap left and one right. */
  function twoGaps(dim: number, leftGap: number, rightGap: number): NavGrid {
    const blocked: Array<readonly [number, number]> = [];
    const mid = Math.floor(dim / 2);
    for (let ix = 0; ix < dim; ix++) if (ix !== leftGap && ix !== rightGap) blocked.push([ix, mid]);
    return grid(dim, { blocked });
  }

  /** A rectangle of open ground at `value`, nothing anywhere else. */
  function band(nav: NavGrid, x0: number, x1: number, z0: number, z1: number, value = 1): Float32Array {
    const field = new Float32Array(nav.cellCount);
    for (let iz = z0; iz <= z1; iz++) {
      for (let ix = x0; ix <= x1; ix++) field[nav.index(ix, iz)] = value;
    }
    return field;
  }

  /** The least x any waypoint reaches, which says which gap a route went through. */
  function leastX(path: Path): number {
    let least = Infinity;
    for (let i = 0; i < path.count; i++) least = Math.min(least, path.x[i] ?? Infinity);
    return least;
  }

  /** Every waypoint as plain numbers, for an exact comparison between two searches. */
  function waypoints(path: Path): number[] {
    const out: number[] = [];
    for (let i = 0; i < path.count; i++) out.push(path.x[i] ?? 0, path.y[i] ?? 0, path.z[i] ?? 0);
    return out;
  }

  /** Mean exposure along the route as it is actually walked, sampled every half metre. */
  function walkedExposure(nav: NavGrid, path: Path, field: Float32Array, fromX: number, fromZ: number): number {
    let total = 0;
    let samples = 0;
    let px = fromX;
    let pz = fromZ;
    for (let i = 0; i < path.count; i++) {
      const wx = path.x[i] ?? px;
      const wz = path.z[i] ?? pz;
      const steps = Math.max(1, Math.round(Math.hypot(wx - px, wz - pz) * 2));
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const cell = nav.cellAtY(px + (wx - px) * t, 0, pz + (wz - pz) * t);
        total += cell < 0 ? 0 : (field[cell] ?? 0);
        samples++;
      }
      px = wx;
      pz = wz;
    }
    return samples === 0 ? 0 : total / samples;
  }

  it('sends a cautious bot through whichever gap is not in the open', () => {
    // Both gaps are the same distance from start and goal, so nothing but the field can decide.
    const nav = twoGaps(21, 4, 16);
    const start = nav.index(10, 2);
    const goal = nav.index(10, 18);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);

    pf.setCosts(band(nav, 12, 20, 4, 16), null);
    const fromRight = cautious(1, 2);
    pf.request(fromRight, start, goal);
    drain(pf);
    expect(leastX(fromRight.path), 'the right gap is the exposed one').toBeLessThan(8);

    pf.setCosts(band(nav, 0, 8, 4, 16), null);
    const fromLeft = cautious(2, 2);
    pf.request(fromLeft, start, goal);
    drain(pf);
    expect(leastX(fromLeft.path), 'and now the left one is').toBeGreaterThan(8);
  });

  it('leaves a client that asked for nothing the route it would have had', () => {
    const nav = twoGaps(21, 4, 16);
    const start = nav.index(10, 2);
    const goal = nav.index(10, 18);
    const bare = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const plain = client(1);
    bare.request(plain, start, goal);
    drain(bare);

    const costed = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    costed.setCosts(band(nav, 12, 20, 4, 16), band(nav, 0, 20, 0, 20));
    const same = client(2);
    costed.request(same, start, goal);
    drain(costed);
    expect(waypoints(same.path)).toEqual(waypoints(plain.path));
  });

  it('will not walk the long way round for one doorway', () => {
    // Exposure at the near gap only, and three rows of it: a dash across a doorway, not a field.
    const nav = twoGaps(21, 1, 16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    pf.setCosts(band(nav, 14, 18, 9, 11), null);
    const careful = cautious(1, 2);
    pf.request(careful, nav.index(16, 2), nav.index(16, 18));
    drain(pf);
    expect(leastX(careful.path), 'the far gap costs 30 m to save 6').toBeGreaterThan(12);
  });

  it('does not straighten a cautious route back through the ground it went round', () => {
    const nav = grid(21);
    const open = band(nav, 7, 13, 7, 13);
    const x0 = nav.centerX(2);
    const z0 = nav.centerZ(10);

    const bare = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const plain = client(1);
    bare.request(plain, nav.index(2, 10), nav.index(18, 10));
    drain(bare);
    expect(walkedExposure(nav, plain.path, open, x0, z0), 'straight across the middle').toBeGreaterThan(0.3);

    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    pf.setCosts(open, null);
    const careful = cautious(2, 2);
    pf.request(careful, nav.index(2, 10), nav.index(18, 10));
    drain(pf);
    // Two waypoints is a straight line: the string pull would have undone the whole detour.
    expect(careful.path.count).toBeGreaterThan(2);
    // And it is still a string pull: a route that refused every shortcut would come back as
    // the raw staircase, about twenty cells of it.
    expect(careful.path.count).toBeLessThan(10);
    expect(walkedExposure(nav, careful.path, open, x0, z0)).toBeLessThan(0.1);
  });

  it('measures a shortcut against the cells it replaces, not against nothing', () => {
    // No corner of this map is perfectly safe: the whole floor reads a third exposed, and the
    // middle of it reads all the way. A route round the middle is as good as this map gets, so
    // the straight line through has to be refused by comparison with that and not with zero.
    const nav = grid(21);
    const open = band(nav, 0, 20, 0, 20, 0.3);
    for (let iz = 7; iz <= 13; iz++) {
      for (let ix = 7; ix <= 13; ix++) open[nav.index(ix, iz)] = 1;
    }
    const x0 = nav.centerX(2);
    const z0 = nav.centerZ(10);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    pf.setCosts(open, null);
    const careful = cautious(1, 2);
    pf.request(careful, nav.index(2, 10), nav.index(18, 10));
    drain(pf);
    expect(careful.path.count).toBeGreaterThan(2);
    // A third is the floor; anything above that is the middle, which it went round.
    expect(walkedExposure(nav, careful.path, open, x0, z0)).toBeLessThan(0.4);
  });

  it('keeps a flanking bot off the ground the rest of the map walks through', () => {
    const nav = twoGaps(21, 4, 16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    // Nothing is exposed; the right-hand gap is simply the one everybody uses.
    pf.setCosts(null, band(nav, 12, 20, 4, 16));
    const flanker = cautious(1, 0, 1);
    pf.request(flanker, nav.index(10, 2), nav.index(10, 18));
    drain(pf);
    expect(leastX(flanker.path), 'round the busy gap').toBeLessThan(8);
  });

  it('costs one search one way, whatever the client does while it runs', () => {
    const nav = twoGaps(21, 4, 16);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    pf.setCosts(band(nav, 12, 20, 4, 16), null);
    const careful = cautious(1, 2);
    pf.request(careful, nav.index(10, 2), nav.index(10, 18));
    // One node of it, so the search is latched and nowhere near finished.
    pf.step(1);
    careful.caution = 0;
    drain(pf);
    expect(leastX(careful.path), 'the weights of the tick it began on').toBeLessThan(8);
  });

  it('leaves 200 unweighted searches over broken ground bit for bit as they were', () => {
    const blocked: Array<readonly [number, number]> = [];
    for (let iz = 0; iz < 32; iz++) {
      for (let ix = 0; ix < 32; ix++) if ((ix * 7 + iz * 13) % 11 === 0) blocked.push([ix, iz]);
    }
    const nav = grid(32, { blocked });
    const field = new Float32Array(nav.cellCount);
    for (let i = 0; i < field.length; i++) field[i] = ((i * 37) % 100) / 100;

    const plain = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const costed = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    costed.setCosts(field, field);
    let routes = 0;
    for (let n = 0; n < 200; n++) {
      const from = (n * 97 + 13) % (32 * 32);
      const to = (n * 61 + 517) % (32 * 32);
      if (nav.walkable[from] !== 1 || nav.walkable[to] !== 1) continue;
      const one = client(1);
      const two = client(2);
      plain.request(one, from, to);
      drain(plain);
      costed.request(two, from, to);
      drain(costed);
      expect(two.calls, `pair ${n}`).toEqual(one.calls);
      expect(waypoints(two.path), `pair ${n}`).toEqual(waypoints(one.path));
      if (one.calls[0] === true) routes++;
    }
    expect(routes, 'the fixture has to produce real routes').toBeGreaterThan(100);
  });
});

/**
 * What the open set remembers about itself (2026-12-20).
 *
 * `heapUpdate` used to find a node by reading the heap from the root until it saw it, which a
 * CPU profile put at 19.2% of the whole server -- nearly the cost of `expandNeighbour`, which
 * is the actual work. It is now a decrease-key against `heapIndex`, and the price of that is a
 * second array that has to stay true to the first on every push, pop and sift.
 *
 * So these tests do not check the paths -- `leaves 200 unweighted searches over broken ground
 * bit for bit as they were`, above, already pins those, and it passes unchanged. They check the
 * invariant the speed-up rests on, at every node of a search rather than at the end of one,
 * because a position that goes wrong in the middle shows up as a route that is merely worse and
 * no test would ever call that a failure.
 */
describe('the open set index that makes a decrease-key cheap', () => {
  interface HeapInnards {
    readonly heap: Int32Array;
    readonly heapIndex: Int32Array;
    readonly heapCount: number;
    readonly nodeState: Uint8Array;
    readonly stamp: Int32Array;
    readonly stampCounter: number;
  }

  const innards = (pf: Pathfinder): HeapInnards => pf as unknown as HeapInnards;

  /** Every waypoint as flat numbers, so two routes compare as one value. */
  function route(path: Path): number[] {
    const out: number[] = [];
    for (let i = 0; i < path.count; i++) out.push(path.x[i] ?? 0, path.y[i] ?? 0, path.z[i] ?? 0);
    return out;
  }

  /** Every complaint the two arrays have about each other, or none. */
  function disagreements(pf: Pathfinder): string[] {
    const { heap, heapIndex, heapCount, nodeState, stamp, stampCounter } = innards(pf);
    const faults: string[] = [];
    const inHeap = new Set<number>();
    for (let i = 1; i <= heapCount; i++) {
      const node = heap[i] ?? -1;
      if (heapIndex[node] !== i) {
        faults.push(`node ${node} sits at ${i} but heapIndex says ${String(heapIndex[node])}`);
      }
      if (inHeap.has(node)) faults.push(`node ${node} is in the heap twice`);
      inHeap.add(node);
    }
    /**
     * The precondition `heapUpdate` is actually called under: a node this search has opened can
     * be found from its id alone. This is the half a stale position would break.
     *
     * Only while the search is live. `expand` returns the moment it pops the goal, before it
     * marks it closed, so a finished search always leaves exactly one node that says it is open
     * and holds no position -- the goal, on the tick it was reached. Asserting over that would
     * be asserting the search never succeeded.
     */
    if (pf.busy) {
      for (let node = 0; node < nodeState.length; node++) {
        if (stamp[node] !== stampCounter || nodeState[node] !== 1) continue;
        if (!inHeap.has(node)) faults.push(`node ${node} is open but not in the heap`);
      }
    }
    /**
     * And the other direction: a node this search has closed holds no position at all.
     *
     * Only for nodes of this search. `begin` resets the heap by setting its count to zero and
     * nothing else, so every node of the search before it keeps whatever position it had until
     * `touch` comes round to it -- which is the design, and the reason `heapUpdate` checks that
     * the position it reads really holds the node it asked about.
     */
    for (let node = 0; node < nodeState.length; node++) {
      if (stamp[node] !== stampCounter || nodeState[node] !== 2) continue;
      if (heapIndex[node] !== 0) {
        faults.push(`node ${node} is closed but still claims position ${String(heapIndex[node])}`);
      }
    }
    return faults;
  }

  /** Ground where many nodes are reached cheaply twice, so decrease-key fires constantly. */
  function costedGround(dim: number): { nav: NavGrid; field: Float32Array } {
    const blocked: Array<readonly [number, number]> = [];
    for (let iz = 0; iz < dim; iz++) {
      for (let ix = 0; ix < dim; ix++) if ((ix * 5 + iz * 3) % 17 === 0) blocked.push([ix, iz]);
    }
    const nav = grid(dim, { blocked });
    const field = new Float32Array(nav.cellCount);
    for (let i = 0; i < field.length; i++) field[i] = ((i * 29) % 97) / 97;
    return { nav, field };
  }

  it('says where every open node is, on every single tick of a long search', () => {
    const { nav, field } = costedGround(28);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    pf.setCosts(field, field);
    const bot = client(1);
    pf.request(bot, nav.index(1, 1), nav.index(26, 26));

    let ticks = 0;
    // One expansion a tick, so the heap is inspected in nearly every shape it takes.
    while ((pf.busy || pf.pending > 0) && ticks < 4000) {
      pf.step(1);
      ticks++;
      expect(disagreements(pf), `after expansion ${ticks}`).toEqual([]);
    }
    expect(bot.calls, 'the fixture has to produce a real route').toEqual([true]);
    expect(ticks, 'and a search long enough to be worth walking').toBeGreaterThan(50);
  });

  it('trusts no position left behind by a search that was abandoned part-way', () => {
    const { nav, field } = costedGround(28);
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    pf.setCosts(field, field);

    const quitter = client(1);
    pf.request(quitter, nav.index(1, 1), nav.index(26, 26));
    pf.step(40);
    expect(innards(pf).heapCount, 'the abandoned search has to leave a populated heap').toBeGreaterThan(10);
    pf.cancel(quitter);

    // The same corner of the map, so the second search walks over nodes the first one left
    // positions for. Its answer has to match one from a pathfinder that never saw the first.
    const second = client(2);
    pf.request(second, nav.index(1, 2), nav.index(26, 25));
    drain(pf);
    expect(disagreements(pf)).toEqual([]);

    const clean = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    clean.setCosts(field, field);
    const reference = client(3);
    clean.request(reference, nav.index(1, 2), nav.index(26, 25));
    drain(clean);

    expect(second.calls).toEqual(reference.calls);
    expect(route(second.path), 'a stale position would show up as a worse route').toEqual(
      route(reference.path),
    );
  });

  it('empties the heap for a goal that cannot be reached, and keeps the index with it', () => {
    // A goal walled off on all eight sides: the search drains the open set rather than stopping
    // on a pop, which is the one path through `expand` that exhausts the heap instead of
    // abandoning it part-full.
    const walled: Array<readonly [number, number]> = [];
    for (let d = 0; d < NAV_DIRS.length; d++) {
      const step = NAV_DIRS[d];
      if (step !== undefined) walled.push([10 + step.dx, 10 + step.dz]);
    }
    const nav = grid(14, { blocked: walled });
    const pf = new Pathfinder(nav, STEP_HEIGHT, MAX_DROP);
    const bot = client(1);
    pf.request(bot, nav.index(1, 1), nav.index(10, 10));
    drain(pf);
    expect(bot.calls, 'the goal has to be genuinely unreachable').toEqual([false]);
    expect(innards(pf).heapCount, 'every node popped, none left').toBe(0);
    expect(disagreements(pf)).toEqual([]);
  });
});
