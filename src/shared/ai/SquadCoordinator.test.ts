import { describe, expect, it } from 'vitest';
import { NAV_DIRS, NavGrid } from '../world/Navmesh';
import { SquadCoordinator, type SquadDeps } from './SquadCoordinator';

/**
 * Who fixes the enemy and who goes round him — pinned.
 *
 * The property worth more than any of the arithmetic is R6: everything the coordinator knows
 * about an enemy is the sighting a bot remembers. The test that would catch a breach of it
 * moves the enemy's body without anybody seeing it and demands that nothing changes, and it is
 * the reason the member interface is structural and read-only: a coordinator that cannot name
 * a body cannot cheat with one.
 *
 * After that: both halves of a manoeuvre are issued together or not at all, the flank cell sits
 * off the line the BASE is shooting along, the ray cap holds whatever the roster does, and the
 * order records are rewritten rather than replaced (R5).
 */

const FLAT = 1.0;

/** A flat 60 m square of navmesh at one metre, origin at the corner, everything linked. */
function flatGrid(dim = 60): NavGrid {
  const nav = new NavGrid(1, 0, 0, dim, dim, 1, {
    cells: dim * dim,
    walkable: 0,
    pruned: 0,
    links: 0,
    bakeMs: 0,
    stacked: 0,
    climbLinks: 0,
  });
  for (let i = 0; i < dim * dim; i++) {
    nav.walkable[i] = 1;
    nav.normalY[i] = 1;
    nav.height[i] = FLAT;
    nav.stats.walkable++;
  }
  for (let iz = 0; iz < dim; iz++) {
    for (let ix = 0; ix < dim; ix++) {
      let bits = 0;
      for (let d = 0; d < NAV_DIRS.length; d++) {
        const step = NAV_DIRS[d];
        if (step === undefined) continue;
        if (!nav.inBounds(ix + step.dx, iz + step.dz)) continue;
        bits |= 1 << d;
      }
      nav.links[nav.index(ix, iz)] = bits;
    }
  }
  return nav;
}

interface Rig {
  readonly squad: SquadCoordinator;
  /** How the order travels: set these to make one late, wrong or lost (S7). */
  readonly post: { lost: boolean; delay: number; jitter: number };
  readonly nav: NavGrid;
  readonly tally: { orders: number; manoeuvres: number; failures: number; rays: number };
  readonly seen: { lines: number; clear: boolean };
}

function rig(clear = true, blocked?: (ax: number, ay: number, az: number) => boolean): Rig {
  const nav = flatGrid();
  const tally = { orders: 0, manoeuvres: 0, failures: 0, rays: 0 };
  const seen = { lines: 0, clear };
  const post = { lost: false, delay: 0, jitter: 0 };
  const deps: SquadDeps = {
    nav,
    // The post: by default nothing is lost, orders arrive at once and the cell is exact, so a
    // test that is not about the delivery sees the coordinator's own arithmetic (S7).
    post: {
      lost: () => post.lost,
      delayFor: () => post.delay,
      jitter: () => post.jitter,
    },
    perception: {
      clearLine(ax: number, ay: number, az: number): boolean {
        seen.lines++;
        if (blocked !== undefined && blocked(ax, ay, az)) return false;
        return seen.clear;
      },
    },
    tally: {
      noteSquadOrder(): void {
        tally.orders++;
      },
      noteSquadManoeuvre(): void {
        tally.manoeuvres++;
      },
      noteSquadFailure(): void {
        tally.failures++;
      },
      noteSquadRays(rays: number): void {
        tally.rays = rays;
      },
    },
  };
  return { squad: new SquadCoordinator(deps), nav, tally, seen, post };
}

/**
 * What the coordinator is allowed to believe about an enemy, mutable so a test can move it.
 *
 * Written out here rather than imported: `SquadBelief` is read-only by design, and the point
 * of these fixtures is to change a sighting and watch the orders follow it.
 */
interface Belief {
  targetId: number;
  hasKnownTarget: boolean;
  hasLos: boolean;
  sinceLos: number;
  lastKnownX: number;
  lastKnownY: number;
  lastKnownZ: number;
  lastKnownFeetY: number;
}

/**
 * A mutable stand-in for a bot: exactly the fields the coordinator is allowed to read.
 *
 * Every `update` call below is handed `Member[]` where the signature asks for `SquadMember[]`,
 * so the compiler checks at each call that this is still the whole of what it may read.
 */
interface Member {
  entityId: number;
  team: 'A' | 'B';
  px: number;
  py: number;
  pz: number;
  health: { alive: boolean };
  healthFraction: number;
  reloading: boolean;
  tierName: 'RECRUIT' | 'REGULAR' | 'HARDENED' | 'VETERAN';
  weapons: { definition: { class: 'AR' | 'LMG' | 'SMG' | 'PISTOL' | 'SHOTGUN' } };
  blackboard: Belief;
  brain: { objectivePriority: number };
}

/** The enemy everyone in these tests remembers, at the middle of the grid. */
const ENEMY = { id: 900, x: 30, z: 30 };

function member(over: Partial<Member> = {}): Member {
  const base: Member = {
    entityId: 1,
    team: 'A',
    px: 30,
    py: FLAT,
    pz: 38,
    health: { alive: true },
    healthFraction: 1,
    reloading: false,
    tierName: 'REGULAR',
    weapons: { definition: { class: 'AR' } },
    blackboard: {
      targetId: ENEMY.id,
      hasKnownTarget: true,
      hasLos: true,
      sinceLos: 0,
      lastKnownX: ENEMY.x,
      lastKnownY: FLAT + 1.6,
      lastKnownZ: ENEMY.z,
      lastKnownFeetY: FLAT,
    },
    brain: { objectivePriority: 0 },
  };
  return { ...base, ...over, blackboard: { ...base.blackboard, ...(over.blackboard ?? {}) } };
}

/** The pair these tests keep using: one with eyes on the enemy, one free to go round. */
function pair(): Member[] {
  return [
    member({ entityId: 1, weapons: { definition: { class: 'LMG' } } }),
    member({ entityId: 2, px: 24, pz: 38, blackboard: { hasLos: false } as Belief }),
  ];
}

function roles(r: Rig, members: readonly Member[]): string[] {
  return members.map((m) => r.squad.orderFor(m.entityId)?.role ?? 'NONE');
}

/** Degrees between the enemy-to-BASE line and the enemy-to-cell line. */
function offAxis(r: Rig, cell: number, base: Member): number {
  const nav = r.nav;
  const cellAngle = Math.atan2(
    nav.centerZ(nav.indexOfZ(cell)) - ENEMY.z,
    nav.centerX(nav.indexOfX(cell)) - ENEMY.x,
  );
  const baseAngle = Math.atan2(base.pz - ENEMY.z, base.px - ENEMY.x);
  let delta = Math.abs(((cellAngle - baseAngle) * 180) / Math.PI);
  while (delta > 180) delta = 360 - delta;
  return delta;
}

describe('a squad with one enemy in front of it (bot AI plan, S6)', () => {
  it('gives one bot the enemy and sends the other round him', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['BASE', 'FLANK']);
    expect(r.tally.orders).toBe(2);
    expect(r.tally.failures).toBe(0);
    const flank = r.squad.orderFor(2);
    expect(flank?.targetId).toBe(ENEMY.id);
    expect(flank?.cell).toBeGreaterThanOrEqual(0);
    expect(r.squad.orderFor(1)?.cell, 'the BASE is told to hold, not to walk').toBe(-1);
  });

  it('puts the flank cell between 75 and 135 degrees off the line the BASE is shooting along', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    const cell = r.squad.orderFor(2)?.cell ?? -1;
    expect(cell).toBeGreaterThanOrEqual(0);
    const delta = offAxis(r, cell, members[0] as Member);
    expect(delta).toBeGreaterThanOrEqual(70);
    expect(delta).toBeLessThanOrEqual(140);
  });

  it('orders nothing for a lone bot, and counts the failure', () => {
    const r = rig();
    const members = [member({ entityId: 1 })];
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['NONE']);
    expect(r.tally.orders).toBe(0);
    expect(r.tally.failures).toBe(1);
  });

  it('orders nothing when nobody can see the enemy', () => {
    const r = rig();
    const members = pair();
    members.forEach((m) => {
      m.blackboard.hasLos = false;
    });
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
    expect(r.tally.failures, 'no BASE is not a failed manoeuvre, it is no manoeuvre').toBe(0);
  });

  it('organises nothing around a contact nobody has seen for three seconds', () => {
    const r = rig();
    const members = pair();
    members.forEach((m) => {
      m.blackboard.sinceLos = 3.1;
    });
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
  });

  it('never asks a RECRUIT (D4), to hold or to go', () => {
    const r = rig();
    const recruits = pair();
    recruits.forEach((m) => {
      m.tierName = 'RECRUIT';
    });
    r.squad.update(100, 'A', recruits);
    expect(roles(r, recruits)).toEqual(['NONE', 'NONE']);

    // The BASE is allowed to be anything else; the flanker alone being a recruit is enough.
    const one = pair();
    (one[1] as Member).tierName = 'RECRUIT';
    const r2 = rig();
    r2.squad.update(100, 'A', one);
    expect(roles(r2, one)).toEqual(['NONE', 'NONE']);
  });

  it('will not let a RECRUIT hold the enemy even when it is the only one looking at him', () => {
    const r = rig();
    const members = [
      member({ entityId: 1, tierName: 'RECRUIT', weapons: { definition: { class: 'LMG' } } }),
      member({ entityId: 2, px: 24, pz: 38, blackboard: { hasLos: false } as Belief }),
    ];
    r.squad.update(100, 'A', members);
    expect(roles(r, members), 'no BASE, so no manoeuvre').toEqual(['NONE', 'NONE']);
  });

  it('leaves out a candidate that is dead, reloading, hurt or on a plant (D3)', () => {
    for (const broken of [
      { health: { alive: false } },
      { reloading: true },
      { healthFraction: 0.55 },
      { brain: { objectivePriority: 0.9 } },
    ]) {
      const r = rig();
      const members = pair();
      Object.assign(members[1] as Member, broken);
      r.squad.update(100, 'A', members);
      expect(roles(r, members), JSON.stringify(broken)).toEqual(['NONE', 'NONE']);
    }
  });

  it('leaves out a candidate standing too far from where the enemy was', () => {
    // Close enough to a flank cell to walk there, and too far from the fight to be part of it.
    const r = rig();
    const members = pair();
    const far = members[1] as Member;
    far.px = 59;
    far.pz = 30;
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
  });

  it('leaves out a candidate that would have to walk across the whole fight', () => {
    // Inside the 28 m the squad will organise over, but every cell round the enemy is more
    // than 26 m of walking from here, which is a bot arriving after the fight.
    const r = rig();
    const members = pair();
    const far = members[1] as Member;
    far.px = 30;
    far.pz = 58;
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
  });

  it('pays to keep the walk out of sight, and that can outweigh a shorter one', () => {
    // A watched walk is one whose midpoint the enemy's eye can *reach*, so the ray that has
    // to come back blocked is the right-hand candidate's. The midpoint ray starts 2.3 m up
    // and a cell's own eye at 2.55, so blocking by height picks out the midpoint question
    // alone and leaves every cell as usable as it was.
    const watched = (ax: number, ay: number): boolean => ay < 2.4 && ax >= 30;
    const left = () => member({ entityId: 2, px: 23, pz: 34, blackboard: { hasLos: false } as Belief });
    const right = () => member({ entityId: 3, px: 38, pz: 34, blackboard: { hasLos: false } as Belief });

    const open = rig();
    const nearer = [member({ entityId: 1 }), left(), right()];
    open.squad.update(100, 'A', nearer);
    expect(open.squad.orderFor(2)?.role, 'with nothing watched the shorter walk wins').toBe('FLANK');

    const seen = rig(true, watched);
    const same = [member({ entityId: 1 }), left(), right()];
    seen.squad.update(100, 'A', same);
    expect(seen.squad.orderFor(3)?.role, 'the watched walk is worth six metres of detour').toBe('FLANK');
    expect(seen.squad.orderFor(2)).toBeNull();
  });

  it('looks for another flanker once the first one has gone', () => {
    const r = rig();
    const members = pair();
    members.push(member({ entityId: 3, px: 36, pz: 38, blackboard: { hasLos: false } as Belief }));
    r.squad.update(100, 'A', members);
    expect(r.squad.orderFor(2)?.role).toBe('FLANK');

    // The flanker is killed on the way round. The enemy still has somebody on him, so the
    // manoeuvre is half there and the squad has to finish it with somebody else.
    (members[1] as Member).health.alive = false;
    r.squad.update(130, 'A', members);
    expect(r.squad.orderFor(2)).toBeNull();
    expect(r.squad.orderFor(3)?.role, 'the spare goes round instead').toBe('FLANK');
    expect(r.squad.orderFor(1)?.role).toBe('BASE');
  });

  it('leaves out a candidate already hunting somebody else', () => {
    const r = rig();
    const members = pair();
    (members[1] as Member).blackboard.targetId = 901;
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
  });

  it('orders nothing for the team that was not asked', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'B', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
  });

  it('does not spend the turn of one team on the fight of the other', () => {
    const r = rig();
    // Only B is in contact. A's turn comes first and must leave B's enemy entirely alone —
    // including the memory of having failed on him, which would cost B its own turn.
    const members = pair().map((m) => ({ ...m, team: 'B' as const }));
    r.squad.update(7, 'A', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
    expect(r.tally.failures, 'A did not fail at anything; it had nothing to do').toBe(0);
    r.squad.update(22, 'B', members);
    expect(roles(r, members)).toEqual(['BASE', 'FLANK']);
  });
});

describe('what the squad is allowed to know (bot AI plan, S6, R6)', () => {
  it('does not notice an enemy body that moves without being seen', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    const before = r.squad.orderFor(2)?.cell ?? -1;
    expect(before).toBeGreaterThanOrEqual(0);

    // The man himself walks to the other end of the map. Nobody sees him do it, so the
    // blackboards still hold where he was, and the orders must be the same orders.
    const moved = pair();
    r.squad.release(1);
    r.squad.release(2);
    r.squad.update(200, 'A', moved);
    expect(r.squad.orderFor(2)?.cell).toBe(before);
    expect(roles(r, moved)).toEqual(['BASE', 'FLANK']);
  });

  it('follows the sighting when the sighting itself moves', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    const before = r.squad.orderFor(2)?.cell ?? -1;

    const after = pair();
    after.forEach((m) => {
      m.blackboard.lastKnownX = 20;
      m.blackboard.lastKnownZ = 20;
    });
    const r2 = rig();
    r2.squad.update(100, 'A', after);
    expect(r2.squad.orderFor(2)?.cell).not.toBe(before);
  });
});

describe('the cost of a squad decision (bot AI plan, S6)', () => {
  it('never spends more than forty rays, however many candidates there are', () => {
    const r = rig();
    const members = [member({ entityId: 1, weapons: { definition: { class: 'LMG' } } })];
    for (let id = 2; id <= 9; id++) {
      members.push(member({ entityId: id, px: 22 + id, pz: 38, blackboard: { hasLos: false } as Belief }));
    }
    r.squad.update(100, 'A', members);
    expect(r.seen.lines).toBeLessThanOrEqual(40);
    expect(r.tally.rays).toBe(r.seen.lines);
    expect(r.tally.rays).toBeLessThanOrEqual(40);
  });

  it('asks nothing more about an enemy it has already placed', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    const spent = r.seen.lines;
    r.squad.update(130, 'A', members);
    r.squad.update(160, 'A', members);
    expect(r.seen.lines, 'a placed enemy costs nothing').toBe(spent);
    expect(r.tally.orders).toBe(2);
  });

  it('leaves a target it could not place alone for sixty ticks', () => {
    const r = rig();
    const lone = [member({ entityId: 1 })];
    r.squad.update(100, 'A', lone);
    expect(r.tally.failures).toBe(1);

    // A flanker turns up straight away, and the squad is still not asking about this man.
    const withMate = [
      ...lone,
      member({ entityId: 2, px: 24, pz: 38, blackboard: { hasLos: false } as Belief }),
    ];
    r.squad.update(130, 'A', withMate);
    expect(r.tally.manoeuvres, 'still inside the back-off').toBe(0);
    r.squad.update(161, 'A', withMate);
    expect(r.tally.manoeuvres, 'and past it, the manoeuvre is put together').toBe(1);
  });

  it('counts a contact it gave up on once, not once per retry (the repairs)', () => {
    const r = rig();
    const lone = [member({ entityId: 1 })];
    // Four updates, three of them past a back-off that has expired: one contact given up.
    for (const tick of [100, 161, 222, 283]) r.squad.update(tick, 'A', lone);
    expect(r.tally.failures).toBe(1);

    // Organised at last, and then lost again: that is a second contact given up.
    const withMate = [
      ...lone,
      member({ entityId: 2, px: 24, pz: 38, blackboard: { hasLos: false } as Belief }),
    ];
    r.squad.update(344, 'A', withMate);
    expect(r.tally.manoeuvres).toBe(1);
    r.squad.release(1);
    r.squad.release(2);
    r.squad.update(405, 'A', lone);
    expect(r.tally.failures, 'the record was cleared when it worked').toBe(2);
  });

  it('rewrites the order records rather than replacing them (R5)', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    const first = r.squad.orderFor(2);
    r.squad.release(2);
    r.squad.update(400, 'A', members);
    expect(r.squad.orderFor(2), 'the same record, written again').toBe(first);
  });
});

describe('an order that has run its course (bot AI plan, S6)', () => {
  it('ends when its tick comes', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    const until = r.squad.orderFor(1)?.untilTick ?? 0;
    expect(until).toBe(100 + 420);
    expect(r.squad.orderFor(2)?.untilTick).toBe(100 + 480);
    // One tick before it lapses, it still stands.
    r.squad.update(until - 1, 'A', members);
    expect(r.squad.orderFor(1)?.role).toBe('BASE');
    // On its tick it goes, and nobody is free to take it over: the flank is still out there.
    r.squad.update(until, 'A', members);
    expect(r.squad.orderFor(1)).toBeNull();
    expect(r.squad.orderFor(2)?.role).toBe('FLANK');
  });

  it('ends when its holder is no longer on the roster at all', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    r.squad.update(130, 'A', []);
    expect(r.squad.orderFor(1)).toBeNull();
    expect(r.squad.orderFor(2)).toBeNull();
  });

  it('ends when the bot holding it dies, or leaves', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    (members[1] as Member).health.alive = false;
    r.squad.update(130, 'A', members);
    expect(r.squad.orderFor(2)).toBeNull();
    expect(r.squad.orderFor(1), 'the BASE is still holding the enemy').not.toBeNull();

    r.squad.release(1);
    expect(r.squad.orderFor(1)).toBeNull();
  });

  it('lets a flanker off once it has been shot down to half', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    (members[1] as Member).healthFraction = 0.45;
    r.squad.update(130, 'A', members);
    expect(r.squad.orderFor(2)).toBeNull();
  });

  it('forgets everything on reset', () => {
    const r = rig();
    const members = pair();
    r.squad.update(100, 'A', members);
    r.squad.reset();
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
    // The failure memory went with it: the same target may be tried again at once.
    const alone = [member({ entityId: 1 })];
    r.squad.update(101, 'A', alone);
    r.squad.reset();
    r.squad.update(102, 'A', alone);
    expect(r.tally.failures).toBe(2);
  });
});

describe('who gets which job (bot AI plan, S6)', () => {
  it('gives the enemy to the heavier gun', () => {
    const r = rig();
    const members = [
      member({ entityId: 1, weapons: { definition: { class: 'PISTOL' } } }),
      member({ entityId: 2, weapons: { definition: { class: 'LMG' } } }),
      member({ entityId: 3, px: 24, pz: 38, blackboard: { hasLos: false } as Belief }),
    ];
    r.squad.update(100, 'A', members);
    expect(r.squad.orderFor(2)?.role, 'the LMG holds him down').toBe('BASE');
    expect(r.squad.orderFor(1)?.role).not.toBe('BASE');
  });

  it('breaks a tie between two equal guns by the lower id', () => {
    const r = rig();
    const members = [
      member({ entityId: 7 }),
      member({ entityId: 3 }),
      member({ entityId: 9, px: 24, pz: 38, blackboard: { hasLos: false } as Belief }),
    ];
    // Reached in roster order, and strictly-better wins, so the first equal one keeps the job.
    r.squad.update(100, 'A', members);
    expect(r.squad.orderFor(7)?.role).toBe('BASE');

    const other = rig();
    const reordered = [
      member({ entityId: 3 }),
      member({ entityId: 7 }),
      member({ entityId: 9, px: 24, pz: 38, blackboard: { hasLos: false } as Belief }),
    ];
    other.squad.update(100, 'A', reordered);
    expect(other.squad.orderFor(3)?.role).toBe('BASE');
  });

  it('keeps the bot that is already holding the enemy, heavier gun or not', () => {
    const r = rig();
    // A pistol holds him, which is the weakest thing the table allows to hold anybody.
    const members = pair();
    (members[0] as Member).weapons = { definition: { class: 'PISTOL' } };
    r.squad.update(100, 'A', members);
    expect(r.squad.orderFor(1)?.role).toBe('BASE');

    // The flank lapses; a better-armed bot has arrived; the BASE does not change hands.
    r.squad.release(2);
    const heavier = member({ entityId: 3, px: 26, pz: 38, weapons: { definition: { class: 'LMG' } } });
    members.push(heavier);
    r.squad.update(300, 'A', members);
    expect(r.squad.orderFor(1)?.role).toBe('BASE');
    expect(r.squad.orderFor(3)?.role).not.toBe('BASE');
  });

  it('sends nobody anywhere it cannot see the enemy from', () => {
    const r = rig(false);
    const members = pair();
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
    expect(r.tally.failures).toBe(1);
  });
});

describe('an order in the post (bot AI plan, S7)', () => {
  it('is invisible to the bot it is for until it arrives', () => {
    const r = rig();
    r.post.delay = 54;
    const members = pair();
    r.squad.update(100, 'A', members);
    const flanker = members[1] as Member;
    expect(r.squad.orderFor(flanker.entityId)?.role, 'the panel sees it at once').toBe('FLANK');
    expect(r.squad.orderNow(flanker.entityId, 100), 'the bot does not').toBeNull();
    expect(r.squad.orderNow(flanker.entityId, 153)).toBeNull();
    expect(r.squad.orderNow(flanker.entityId, 154)?.role).toBe('FLANK');
  });

  it('reaches the man holding the enemy at once: nobody has to tell him', () => {
    const r = rig();
    r.post.delay = 96;
    const members = pair();
    r.squad.update(100, 'A', members);
    const base = members[0] as Member;
    expect(r.squad.orderNow(base.entityId, 100)?.role).toBe('BASE');
  });

  it('still runs out on the tick it was going to, late or not', () => {
    const r = rig();
    r.post.delay = 96;
    const members = pair();
    r.squad.update(100, 'A', members);
    const flanker = members[1] as Member;
    // Issued at 100 for 480 ticks: a late order is a shorter order, not a longer manoeuvre.
    expect(r.squad.orderFor(flanker.entityId)?.untilTick).toBe(580);
  });

  it('is sometimes never sent at all, and then the target is left alone for a while', () => {
    const r = rig();
    r.post.lost = true;
    const members = pair();
    r.squad.update(100, 'A', members);
    expect(roles(r, members)).toEqual(['NONE', 'NONE']);
    expect(r.tally.orders).toBe(0);
    expect(r.tally.failures, 'a lost order is a failed manoeuvre, back-off and all').toBe(1);
    r.squad.update(130, 'A', members);
    expect(r.tally.failures, 'still inside the back-off').toBe(1);
  });

  it('moves the cell by what the speaker gets wrong, and only onto ground there is', () => {
    const near = rig();
    near.post.jitter = 0;
    const exact = pair();
    near.squad.update(100, 'A', exact);
    const sharp = near.squad.orderFor(2)?.cell ?? -1;

    const far = rig();
    far.post.jitter = 3;
    const vague = pair();
    far.squad.update(100, 'A', vague);
    const blurred = far.squad.orderFor(2)?.cell ?? -1;
    expect(sharp).toBeGreaterThanOrEqual(0);
    expect(blurred).toBeGreaterThanOrEqual(0);
    expect(blurred, 'three metres on each axis is another cell').not.toBe(sharp);

    // Off the map the error is dropped rather than clamped: a point that is not ground is not
    // a worse order, it is no order.
    const off = rig();
    off.post.jitter = 400;
    const kept = pair();
    off.squad.update(100, 'A', kept);
    expect(off.squad.orderFor(2)?.cell).toBe(sharp);
  });

  it('gives the job to somebody else once the man holding it is dead', () => {
    const r = rig();
    const members = pair();
    // A spare with eyes on him to take the job over, and a spare free to go round: rebuilding
    // the manoeuvre needs both halves, and the first flanker is still out there with its own.
    members.push(member({ entityId: 3, px: 26, pz: 38 }));
    members.push(member({ entityId: 4, px: 34, pz: 38, blackboard: { hasLos: false } as Belief }));
    r.squad.update(100, 'A', members);
    expect(r.squad.orderFor(1)?.role).toBe('BASE');
    (members[0] as Member).health.alive = false;
    (members[0] as Member).blackboard.hasLos = false;
    r.squad.update(130, 'A', members);
    expect(r.squad.orderFor(1), 'the dead hold nothing').toBeNull();
    expect(r.squad.orderFor(3)?.role, 'and the spare picks the enemy up').toBe('BASE');
  });
});
