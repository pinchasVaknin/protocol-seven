import { describe, expect, it } from 'vitest';
import { installClock } from '../core/Clock';
import { createGameBus } from '../core/Events';
import { Btn, isDown } from '../core/InputCommand';
import { DT } from '../core/Loop';
import { DamageSystem } from '../combat/DamageSystem';
import { DEFAULT_HEALTH_CONFIG } from '../player/Health';
import { DEFAULT_MOVEMENT_CONFIG } from '../player/MovementConfig';
import { cloneWeaponDef, requireWeapon } from '../weapons/WeaponDefs';
import { DEFAULT_VIEWMODEL_CONFIG } from '../weapons/ViewmodelConfig';
import { loadMapCollision } from '../world/MapLoader';
import { bakeNavmesh, samplePatrolCells } from '../world/NavBake';
import type { NavGrid } from '../world/NavGrid';
import { GREYBOX_MAP } from '../world/maps/greybox';
import { Bot, type BotDeps } from './Bot';
import { navBakeOptionsFor } from './BotDirector';
import type { BrainDeps } from './BotBrain';
import { TacticalTally } from './TacticalTally';
import type { TacticalInput } from './Tactics';
import { CoverIndex } from './Cover';
import { cloneTierTable, DEFAULT_PERCEPTION, DEFAULT_TIERS, type TierTable } from './DifficultyTiers';
import { makeObjectiveTarget, type ObjectiveProvider, type ObjectiveTarget } from './ObjectiveIntent';
import type { SquadOrder } from './SquadCoordinator';
import { Pathfinder } from './Pathing';
import { Perception } from './Perception';

/**
 * The decision layer, pinned: `decide` picks a state, `steer` turns it into one command.
 *
 * Both are driven here through the real stack — greybox collision, a baked navmesh, a real
 * `PlayerController` and `WeaponSystem` — for the reason S6.1 gives: the command the brain
 * writes is the command the player's sampler writes, so a test against a stub controller
 * would pin the stub and nothing else.
 *
 * ## The scores and the dice
 *
 * With a target in sight the brain no longer rolls dice: it scores HOLD, PUSH, FALL_BACK and
 * FLANK (`Tactics.ts`, S4 of the bot AI plan) and tries them best first. The rig sets
 * `decisionNoise` to 0, so a score here is the formula and nothing else, and most cases use
 * `CALM`, a tier table with `pushAggression` and `flankChance` at zero: there PUSH and FLANK are
 * unavailable and HOLD wins, which is how the *order* of the remaining branches becomes
 * observable at all. The noise is pinned by its own tests. Dice remain where the plan keeps them —
 * the lost-target flank and push, the flank's side, the strafe — and are pinned by counting what a
 * fixed seed actually does over 120 ticks: that count moves if the number or the order of `Rng`
 * calls moves, which is the one failure a refactor of `steer` is most likely to cause and the
 * hardest to see by eye.
 *
 * ## What is deliberately not pinned
 *
 * `trySeekCover` on a live greybox depends on which of the map's authored cover points the
 * navmesh accepted and on a raycast per candidate. The cases here assert the *state* it
 * leaves behind, never a particular slot index.
 */

let fakeNow = 0;
installClock({ nowMs: () => fakeNow++ });

const COLLISION = loadMapCollision(GREYBOX_MAP);
const NAV: NavGrid = bakeNavmesh(
  COLLISION.collision,
  GREYBOX_MAP.navBounds,
  navBakeOptionsFor(GREYBOX_MAP, DEFAULT_MOVEMENT_CONFIG),
);
const PATROL_CELLS = samplePatrolCells(NAV, 7);

/** Open floor in the middle of the greybox arena, clear of every prop. */
const AT = { x: -20, y: 0.05, z: -14 };

/**
 * A greybox spawn with room on every side, for the two manoeuvres that need somewhere to go.
 *
 * `AT` is a corner, and both the retreat and the flank sweep bearings out to fourteen metres:
 * from a corner every one of them lands off the navmesh, the manoeuvre falls through, and the
 * test would be pinning the arena's walls rather than the decision.
 */
const OPEN = { x: -10.5, y: 0.05, z: 1.5 };

/**
 * Regular, with every die loaded to zero: no push roll, no flank roll, no strafe.
 *
 * The break point is pinned too, so that "badly hurt" in these tests means half health whatever
 * the shipped ladder says it means.
 */
const CALM: TierTable = (() => {
  const table = cloneTierTable(DEFAULT_TIERS);
  for (const tier of ['RECRUIT', 'REGULAR', 'HARDENED', 'VETERAN'] as const) {
    table[tier].pushAggression = 0;
    table[tier].flankChance = 0;
    table[tier].strafeBias = 0;
    table[tier].coverHealthFraction = 0.65;
  }
  return table;
})();

/** Calm, except that the manoeuvre named here is certain rather than a roll. */
function committedTo(move: 'push' | 'flank'): TierTable {
  const table = cloneTierTable(CALM);
  for (const tier of ['RECRUIT', 'REGULAR', 'HARDENED', 'VETERAN'] as const) {
    if (move === 'push') table[tier].pushAggression = 1;
    else table[tier].flankChance = 1;
  }
  return table;
}

interface Rig {
  readonly bot: Bot;
  readonly brain: BrainDeps;
  /** What the mode is offering this bot, or null. Read through the `objectives` closure. */
  setObjective(provider: ObjectiveProvider | null): void;
  setStreakObjective(provider: ObjectiveProvider | null): void;
  /** How many team-mates `alliesNear` reports, for the radius it is asked about (S3b). */
  setAllies(count: (radius: number) => number): void;
  /** The squad order the brain is handed, or null (S7). */
  setOrder(order: SquadOrder | null): void;
  /** Ids the brain handed an order back for, in order (S7). */
  readonly released: number[];
}

function rig(tiers: TierTable = CALM, seed = 1234, at = AT): Rig {
  const bus = createGameBus();
  let objectives: ObjectiveProvider | null = null;
  let streakObjectives: ObjectiveProvider | null = null;
  let allies: (radius: number) => number = () => 0;
  let order: SquadOrder | null = null;
  const released: number[] = [];
  const brain: BrainDeps = {
    nav: NAV,
    pathfinder: new Pathfinder(NAV, DEFAULT_MOVEMENT_CONFIG.stepHeight, DEFAULT_MOVEMENT_CONFIG.groundSnapDist),
    cover: new CoverIndex(GREYBOX_MAP.coverPoints, NAV),
    perception: new Perception(COLLISION.collision),
    patrolCells: PATROL_CELLS,
    objectives: () => objectives,
    streakObjectives: () => streakObjectives,
    pushScale: () => 1,
    standing: () => 0,
    tally: new TacticalTally(),
    frozen: () => false,
    alliesNear: (_bot, radius) => allies(radius),
    orderFor: () => order,
    releaseOrder: (entityId) => {
      released.push(entityId);
      order = null;
    },
  };
  const deps: BotDeps = {
    world: COLLISION.collision,
    bus,
    damage: new DamageSystem(bus),
    movement: DEFAULT_MOVEMENT_CONFIG,
    healthConfig: DEFAULT_HEALTH_CONFIG,
    weaponDef: cloneWeaponDef(requireWeapon('ar_carbine')),
    viewmodelConfig: DEFAULT_VIEWMODEL_CONFIG,
    tiers,
    perceptionConfig: DEFAULT_PERCEPTION,
    brain,
  };
  const bot = new Bot({ entityId: 101, displayName: 'BOT ONE', team: 'A', tier: 'REGULAR', seed }, deps);
  bot.spawn(at.x, at.y, at.z, 0);
  // The scores alone (S4): a test about the noise turns it back on.
  bot.brain.decisionNoise = 0;
  return {
    bot,
    brain,
    setObjective: (p) => {
      objectives = p;
    },
    setStreakObjective: (p) => {
      streakObjectives = p;
    },
    setAllies: (count) => {
      allies = count;
    },
    setOrder: (next) => {
      order = next;
    },
    released,
  };
}

/** A bot that can see something `range` metres to one side of it; east by default. */
function sees(bot: Bot, range: number, side: 1 | -1 = 1): void {
  bot.blackboard.noteSighting(2, bot.px + side * range, 1.6, bot.pz, 0, range, 0);
}

/** A bot that believes in a target it can no longer see. */
function remembers(bot: Bot, range: number, sinceLos: number, confidence: number): void {
  sees(bot, range);
  bot.blackboard.hasLos = false;
  bot.blackboard.sinceLos = sinceLos;
  bot.blackboard.confidence = confidence;
}

/** A straight route through the given points, as the pathfinder would have left it. */
function layPath(bot: Bot, points: ReadonlyArray<readonly [number, number, number]>): void {
  points.forEach(([x, y, z], i) => {
    bot.path.x[i] = x;
    bot.path.y[i] = y;
    bot.path.z[i] = z;
  });
  bot.path.count = points.length;
  bot.path.cursor = 0;
  bot.path.goalIndex = NAV.nearestCell(...(points[points.length - 1] ?? [0, 0, 0]));
}

/** A provider that offers one target and records every arrival reported to it. */
function provider(target: ObjectiveTarget): { provider: ObjectiveProvider; arrivals: number } {
  const record = { arrivals: 0 };
  const p: ObjectiveProvider = {
    assign: () => target,
    onArrived: () => {
      record.arrivals++;
    },
  };
  return { provider: p, get arrivals() {
    return record.arrivals;
  } };
}

function steerOnce(bot: Bot, roster: readonly Bot[] = []): void {
  bot.brain.steer(bot, bot.lastCommand as never, roster.length > 0 ? roster : [bot]);
}

/** A whole tick: the controller runs, so the bot actually walks and is actually grounded. */
function tick(bot: Bot, index: number): void {
  bot.beginTick();
  bot.advance(index, index * 16, [bot]);
}

/**
 * A bot that has seen something and is therefore in ENGAGE.
 *
 * Reached by a decision rather than by assignment, because the machine refuses the tactical
 * states to a bot that has just spawned — IDLE reaches neither SUPPRESS nor SEEK_COVER nor
 * PUSH. A test that wrote the state directly would pin an edge that no bot can ever take.
 */
function engaged(r: Rig, range = 10): void {
  sees(r.bot, range);
  r.bot.brain.decide(r.bot);
  expect(r.bot.brain.state).toBe('ENGAGE');
}

describe('a fresh brain', () => {
  it('starts idle with no goal and no diagnostics', () => {
    const { bot } = rig();
    const brain = bot.brain;
    expect(brain.state).toBe('IDLE');
    expect(brain.goal).toBe('NONE');
    expect(brain.stateTime).toBe(0);
    expect([brain.goalCell, brain.coverSlot]).toEqual([-1, -1]);
    expect([brain.stuckEvents, brain.pathFailures, brain.replans, brain.climbsCompleted]).toEqual([0, 0, 0, 0]);
    expect([brain.sprintFlips, brain.sprintStarts, brain.sprintTicks, brain.travelTicks]).toEqual([0, 0, 0, 0]);
    expect([brain.objectiveId, brain.objectiveLabel, brain.objectiveAction]).toEqual(['', '', '']);
  });

  it('is put back to idle by reset, keeping the counters a match reads', () => {
    const { bot } = rig();
    const brain = bot.brain;
    brain.state = 'ENGAGE';
    brain.stateTime = 9;
    brain.goal = 'FLANK';
    brain.goalCell = 42;
    brain.coverSlot = 3;
    brain.stuckEvents = 5;
    brain.reset();
    expect(brain.state).toBe('IDLE');
    expect(brain.stateTime).toBe(0);
    expect(brain.goal).toBe('NONE');
    expect([brain.goalCell, brain.coverSlot]).toEqual([-1, -1]);
    // A diagnostic survives a respawn: the director owns when it is zeroed.
    expect(brain.stuckEvents).toBe(5);
  });
});

describe('deciding, in order of urgency', () => {
  it('sends a dead bot to DEAD before it asks anything else', () => {
    const { bot } = rig();
    sees(bot, 10);
    bot.health.applyDamage(1000);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('DEAD');
  });

  it('lets a reload in progress own the bot', () => {
    const { bot } = rig();
    sees(bot, 10);
    bot.weapons.weapon.reloading = true;
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('RELOAD');
    expect(bot.brain.goal).toBe('NONE');
  });

  it('reloads a dry magazine when nothing can see it', () => {
    const { bot } = rig();
    bot.weapons.weapon.mag = 0;
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('RELOAD');
  });

  it('reloads a magazine that is merely low, as a fraction of its size (M7)', () => {
    const { bot } = rig();
    // The carbine's 30-round magazine reloads at 8, which is what it did in M3.
    bot.weapons.weapon.mag = 8;
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('RELOAD');
    bot.brain.reset();
    bot.weapons.weapon.mag = 9;
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('PATROL');
  });

  it('refuses to reload with nothing left to reload from', () => {
    const { bot } = rig();
    bot.weapons.weapon.mag = 0;
    bot.weapons.weapon.reserve = 0;
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('PATROL');
  });

  it('keeps shooting a low magazine while the target is in sight', () => {
    const { bot } = rig();
    sees(bot, 10);
    bot.weapons.weapon.mag = 8;
    bot.brain.decide(bot);
    // Low and seeing is not urgent: the engagement wins until the magazine is dry.
    expect(bot.brain.state).toBe('ENGAGE');
  });

  it('takes cover to reload a dry magazine under fire, with no pistol to draw', () => {
    const r = rig();
    engaged(r);
    r.bot.weapons.weapon.mag = 0;
    // The pistol would otherwise be the answer at this range (S5b); emptied, so this is still
    // the reload's own case. Drawing it is tested in "the pistol a bot draws" below.
    const pistol = r.bot.weapons.inventory.at(1);
    if (pistol === undefined) throw new Error('no sidearm');
    pistol.mag = 0;
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('SEEK_COVER');
    expect(r.bot.brain.goal).toBe('COVER');
    expect(r.bot.brain.coverSlot).toBeGreaterThanOrEqual(0);
  });

  it('sends a bot that has only just spawned to look where the unseen target was (S1)', () => {
    // SUPPRESS is not reachable from IDLE, so the bot walks to the spot instead of shooting at it.
    const { bot } = rig();
    remembers(bot, 10, 1.0, 0.9);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('INVESTIGATE');
    expect(bot.brain.goal).toBe('INVESTIGATE');
    expect(Math.hypot(bot.brain.goalX - (AT.x + 10), bot.brain.goalZ - AT.z)).toBeLessThan(4);
  });

  it('fights a target it sees while patrolling, with no goal (S1)', () => {
    const { bot } = rig();
    bot.brain.state = 'PATROL';
    bot.brain.goalX = 1;
    sees(bot, 10);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('ENGAGE');
    expect(bot.brain.goal).toBe('NONE');
  });

  it('does not arm a first burst merely by entering ENGAGE without fresh perception', () => {
    const { bot } = rig();
    sees(bot, 10);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('ENGAGE');
    expect(bot.combat.firstBursts).toBe(0);
  });

  it('shoots at the spot for a beat when an investigating bot has just lost the target (S1)', () => {
    const { bot } = rig();
    bot.brain.state = 'INVESTIGATE';
    remembers(bot, 10, 0.5, 0.9);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('SUPPRESS');
    expect(bot.brain.goal).toBe('NONE');
  });

  it('walks on to the spot once that beat has passed (S1)', () => {
    const { bot } = rig();
    bot.brain.state = 'INVESTIGATE';
    remembers(bot, 10, 2.0, 0.9);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('INVESTIGATE');
    expect(bot.brain.goal).toBe('INVESTIGATE');
  });

  it('goes back to patrol when it is standing on the last known spot and nothing is there (S1)', () => {
    const { bot } = rig();
    bot.brain.state = 'INVESTIGATE';
    remembers(bot, 0.5, 2.0, 0.9);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('PATROL');
  });

  it('reloads a dry magazine while seeing, in PATROL, since cover is out of reach (S1)', () => {
    const { bot } = rig();
    bot.brain.state = 'PATROL';
    bot.weapons.weapon.mag = 0;
    // Outside the pistol's draw range (S5b), so this is still the reload's case.
    sees(bot, 30);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('RELOAD');
  });

  it('a hurt bot in IDLE that sees an enemy fights instead of asking to be refused (S1)', () => {
    const { bot, brain } = rig();
    sees(bot, 10);
    bot.health.applyDamage(100);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('ENGAGE');
    expect(brain.tally.summary().rejected).toBe(0);
  });

  it('no manoeuvre is tried from a state that may not enter it, and none leaves a goal or a slot behind (S1)', () => {
    const { bot, brain } = rig(CALM, 1234, OPEN);
    bot.brain.state = 'PATROL';
    sees(bot, 10);
    const tries = bot.brain as unknown as Record<string, (b: unknown, r?: number) => boolean>;
    for (const name of ['tryPush', 'tryFallBack', 'tryFlank', 'trySeekCover']) {
      expect(tries[name]?.call(bot.brain, bot, 21), name).toBe(false);
      expect(bot.brain.goal, name).toBe('NONE');
      expect(bot.brain.coverSlot, name).toBe(-1);
    }
    expect(brain.tally.summary().rejected).toBe(0);
  });

  it('tally: counts the decision', () => {
    const { bot, brain } = rig();
    sees(bot, 10);
    bot.brain.decide(bot);
    const s = brain.tally.summary();
    expect(s.decisions).toBe(1);
    expect(s.losDecisions).toBe(1);
    expect(s.idleLosDecisions).toBe(1);
  });

  it('tally: counts a steer tick in the state the bot is in', () => {
    const { bot, brain } = rig();
    steerOnce(bot);
    expect(brain.tally.summary().steerTicks).toBe(1);
    expect(brain.tally.summary().stateTicks.IDLE).toBe(1);
  });

  it('holds a committed flank through a changing tactical picture (M4)', () => {
    const { bot } = rig();
    bot.brain.state = 'FLANK';
    bot.brain.stateTime = 1;
    layPath(bot, [[AT.x + 4, AT.y, AT.z]]);
    sees(bot, 10);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('FLANK');
  });

  it('closes harder and stays longer for a side that is behind', () => {
    const level = rig(committedTo('push'));
    const behind = rig(committedTo('push'));
    Object.assign(behind.brain, { standing: () => -1 });
    for (const r of [level, behind]) {
      Object.assign(r.brain, { pushScale: () => 0.5 });
      engaged(r, 10);
      // 55% health: under the pinned break point of 0.65, over it once that is cut by a quarter.
      r.bot.health.applyDamage(r.bot.health.max * 0.45);
      sees(r.bot, 10);
      r.bot.brain.decide(r.bot);
    }
    expect(level.bot.brain.state).toBe('SEEK_COVER');
    expect(behind.bot.brain.state).not.toBe('SEEK_COVER');
    const { tacticalInput } = behind.bot.brain as unknown as { tacticalInput: TacticalInput };
    expect(tacticalInput.push).toBeCloseTo(0.5 * 1.3, 9);
  });

  it('drops a committed flank once it has run long enough', () => {
    const { bot } = rig();
    bot.brain.state = 'FLANK';
    bot.brain.stateTime = 5.5;
    layPath(bot, [[AT.x + 4, AT.y, AT.z]]);
    sees(bot, 10);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('ENGAGE');
  });

  it('drops a committed flank when badly hurt', () => {
    const { bot } = rig();
    bot.brain.state = 'FLANK';
    bot.brain.stateTime = 1;
    layPath(bot, [[AT.x + 4, AT.y, AT.z]]);
    sees(bot, 10);
    // Health runs to 200, so this is a bot at half, under Regular's 0.65 break point.
    bot.health.applyDamage(100);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('SEEK_COVER');
  });

  it('keeps a committed flank through a wound that does not reach the break point', () => {
    const { bot } = rig();
    bot.brain.state = 'FLANK';
    bot.brain.stateTime = 1;
    layPath(bot, [[AT.x + 4, AT.y, AT.z]]);
    sees(bot, 10);
    // Exactly at 0.65, which the strict comparison does not call hurt.
    bot.health.applyDamage(70);
    expect(bot.healthFraction).toBe(0.65);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('FLANK');
  });

  it('engages what it can see', () => {
    const { bot } = rig();
    sees(bot, 10);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('ENGAGE');
    expect(bot.brain.goal).toBe('NONE');
  });

  it('suppresses the last known position for a beat after losing sight', () => {
    const r = rig();
    engaged(r);
    remembers(r.bot, 10, 1.0, 0.9);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('SUPPRESS');
    expect(r.bot.brain.goal).toBe('NONE');
  });

  it('stops suppressing once the belief is old', () => {
    const r = rig();
    engaged(r);
    remembers(r.bot, 10, 2.0, 0.9);
    r.bot.brain.decide(r.bot);
    // Believed but stale: it goes and looks instead of shooting at a memory.
    expect(r.bot.brain.state).toBe('PUSH');
    expect(r.bot.brain.goal).toBe('PUSH');
  });

  it('stops suppressing once the belief is weak', () => {
    const r = rig();
    engaged(r);
    remembers(r.bot, 10, 1.0, 0.3);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('PUSH');
  });

  it('investigates a position it has not reached yet', () => {
    const { bot } = rig();
    bot.blackboard.noteInvestigate(AT.x + 9, AT.y + 1.2, AT.z);
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('INVESTIGATE');
    expect(bot.brain.goal).toBe('INVESTIGATE');
    expect(bot.brain.goalX).toBe(AT.x + 9);
    expect(bot.brain.goalZ).toBe(AT.z);
  });

  it('forgets an investigation it has already walked into', () => {
    const { bot } = rig();
    bot.blackboard.noteInvestigate(AT.x + 0.3, AT.y, AT.z);
    bot.brain.decide(bot);
    // That is the point of hearing being imprecise: arrive, find nothing, carry on.
    expect(bot.blackboard.investigateValid).toBe(false);
    expect(bot.brain.state).toBe('PATROL');
  });

  it('falls through to a patrol route that crosses the map', () => {
    const { bot } = rig();
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('PATROL');
    expect(bot.brain.goal).toBe('PATROL');
    expect(Math.hypot(bot.brain.goalX - bot.px, bot.brain.goalZ - bot.pz)).toBeGreaterThanOrEqual(7);
  });

  it('keeps a patrol goal it is already walking to', () => {
    const { bot } = rig();
    bot.brain.decide(bot);
    const goal = { x: bot.brain.goalX, z: bot.brain.goalZ };
    layPath(bot, [[goal.x, AT.y, goal.z]]);
    bot.brain.decide(bot);
    expect(bot.brain.goalX).toBe(goal.x);
    expect(bot.brain.goalZ).toBe(goal.z);
  });
});

describe('the three manoeuvres a visible target can earn', () => {
  it('closes on a target further out than the weapon wants to fight at', () => {
    // The carbine's preferred range is 21 m, and a bot standing at 30 m with the push rolled
    // certain walks in. The goal is a navmesh cell, never the raw sighting.
    // ENGAGE first, because the machine refuses PUSH out of IDLE: at 12 m the weapon is
    // already where it wants to be, so no roll happens on the way in.
    const r = rig(committedTo('push'));
    engaged(r, 12);
    sees(r.bot, 30);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('PUSH');
    expect(r.bot.brain.goal).toBe('PUSH');
    expect(r.bot.brain.goalY).toBeCloseTo(0, 2);
    expect(Math.hypot(r.bot.brain.goalX - (AT.x + 30), r.bot.brain.goalZ - AT.z)).toBeLessThan(4);
  });

  it('gives ground when a target gets inside its comfortable range', () => {
    // Three metres is inside the carbine's 4 m floor, so the bot backs off toward 21 m rather
    // than stand there and lose. The retreat is a PUSH goal: a cell, swept by bearing.
    const r = rig(CALM, 1234, OPEN);
    engaged(r, 12);
    sees(r.bot, 3, -1);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('PUSH');
    expect(r.bot.brain.goal).toBe('PUSH');
    // Away from the target, which is three metres west of the bot.
    expect(r.bot.brain.goalX).toBeGreaterThan(r.bot.px);
    expect(Math.hypot(r.bot.brain.goalX - r.bot.px, r.bot.brain.goalZ - r.bot.pz)).toBeGreaterThan(3);
  });

  it('takes a wide route to the side when the flank comes up', () => {
    const r = rig(committedTo('flank'), 1234, OPEN);
    // ENGAGE first, by way of a sighting no flanking bearing can be pathed to — which is
    // the case the test below this one is about.
    r.bot.blackboard.noteSighting(2, 400, 1.6, 400, 0, 560, 0);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');

    sees(r.bot, 12);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('FLANK');
    expect(r.bot.brain.goal).toBe('FLANK');
    // Around the target rather than at it: the goal is well off the line between the two.
    const toTarget = Math.atan2(0, 12);
    const toGoal = Math.atan2(r.bot.brain.goalZ - r.bot.pz, r.bot.brain.goalX - r.bot.px);
    expect(Math.abs(toGoal - toTarget)).toBeGreaterThan(0.4);
    // On the flat: the greybox has no deck, so the high route finds nothing to take.
    expect(r.bot.brain.goalY).toBeLessThan(OPEN.y + 1.5);
  });

  it('draws exactly five numbers per four decisions while it holds, whatever the noise scale (S4)', () => {
    for (const scale of [0, 1]) {
      const held = rig();
      const ref = rig();
      held.bot.brain.decisionNoise = scale;
      engaged(held, 15);
      engaged(ref, 15);
      for (let i = 0; i < 4; i++) {
        held.bot.brain.decide(held.bot);
        expect(held.bot.brain.state).toBe('ENGAGE');
        expect(held.bot.brain.action).toBe('HOLD');
      }
      for (let i = 0; i < 5; i++) ref.bot.rng.float();
      expect(held.bot.rng.float(), `scale ${scale}`).toBe(ref.bot.rng.float());
    }
  });

  /** The brain's private scratch, read by the wiring tests below. */
  function scratch(bot: Bot): { tacticalInput: TacticalInput } {
    return bot.brain as unknown as { tacticalInput: TacticalInput };
  }

  /** Push and flank both certain. */
  function eager(): TierTable {
    const table = committedTo('push');
    for (const tier of ['RECRUIT', 'REGULAR', 'HARDENED', 'VETERAN'] as const) table[tier].flankChance = 1;
    return table;
  }

  it('fills the situation the scores read from what the bot believes (S4)', () => {
    const r = rig(committedTo('push'));
    Object.assign(r.brain, { pushScale: () => 3 });
    engaged(r, 12);
    r.bot.health.applyDamage(r.bot.health.max * 0.3);
    r.bot.blackboard.sinceDamage = 1.4;
    sees(r.bot, 12);
    r.bot.blackboard.visibleEnemies = 2;
    r.bot.brain.decide(r.bot);
    const input = scratch(r.bot).tacticalInput;
    expect(input.range).toBe(12);
    expect(input.push).toBe(1);
    expect(input.wound).toBeCloseTo(0.3, 9);
    expect(input.outnumbered).toBe(true);
    expect(input.underFire).toBe(true);
    expect(input.current).toBe('HOLD');

    r.bot.blackboard.sinceDamage = 1.6;
    sees(r.bot, 12);
    r.bot.blackboard.visibleEnemies = 1;
    r.bot.brain.decide(r.bot);
    expect(input.underFire).toBe(false);
    expect(input.outnumbered).toBe(false);
  });

  it('draws the noise as five floats scaled to 0.35 (S4)', () => {
    const r = rig();
    const ref = rig();
    engaged(r, 15);
    engaged(ref, 15);
    r.bot.brain.decide(r.bot);
    const noise = scratch(r.bot).tacticalInput.noise;
    for (let i = 0; i < 5; i++) expect(noise[i]).toBe(ref.bot.rng.float() * 0.35);
  });

  it('draws the noise again on the first decision after a reset (S4)', () => {
    const r = rig();
    const ref = rig();
    engaged(r, 15);
    engaged(ref, 15);
    r.bot.brain.decide(r.bot);
    for (let i = 0; i < 5; i++) ref.bot.rng.float();
    r.bot.brain.reset();
    engaged(r, 15);
    r.bot.brain.decide(r.bot);
    for (let i = 0; i < 5; i++) ref.bot.rng.float();
    expect(r.bot.rng.float()).toBe(ref.bot.rng.float());
  });

  it('remembers what it did, HOLD included, and forgets it on reset (S4)', () => {
    const r = rig(committedTo('flank'), 1234, OPEN);
    engaged(r, 12);
    sees(r.bot, 12);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.action).toBe('FLANK');
    expect(scratch(r.bot).tacticalInput.current).toBe('HOLD');
    // Every flank bearing off the navmesh: the flank fails and the bot holds.
    r.bot.blackboard.noteSighting(2, 400, 1.6, 400, 0, 560, 0);
    r.bot.brain.decide(r.bot);
    expect(scratch(r.bot).tacticalInput.current).toBe('FLANK');
    expect(r.bot.brain.action).toBe('HOLD');
    r.bot.brain.action = 'PUSH';
    r.bot.brain.reset();
    expect(r.bot.brain.action).toBe('HOLD');
  });

  it('tries the next best when the best cannot be carried out, and starts each decision afresh (S4)', () => {
    const r = rig(eager(), 1234, OPEN);
    engaged(r, 12);
    // At 30 m FLANK scores 0.88 and PUSH 0.825. The flank is made to fail, once, by hand.
    const brain = r.bot.brain as unknown as { tryFlank(bot: Bot): boolean };
    let flanks = 0;
    brain.tryFlank = () => {
      flanks++;
      return false;
    };
    sees(r.bot, 30);
    r.bot.brain.decide(r.bot);
    expect(flanks).toBe(1);
    expect(r.bot.brain.action).toBe('PUSH');
    // Next decision, with the real flank back: it is tried again rather than remembered as failed.
    delete (brain as { tryFlank?: unknown }).tryFlank;
    r.bot.brain.action = 'HOLD';
    sees(r.bot, 30);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.action).toBe('FLANK');
  });

  it('decides the same way twice from the same seed, noise and all (S4)', () => {
    const run = (): string[] => {
      const r = rig(committedTo('flank'), 99, OPEN);
      r.bot.brain.decisionNoise = 1;
      const seen: string[] = [];
      for (let i = 0; i < 120; i++) {
        sees(r.bot, 8 + (i % 7) * 3, i % 2 === 0 ? 1 : -1);
        r.bot.blackboard.visibleEnemies = 1 + (i % 3);
        r.bot.brain.decide(r.bot);
        seen.push(`${r.bot.brain.state}/${r.bot.brain.action}/${r.bot.brain.goalX.toFixed(3)}`);
      }
      return seen;
    };
    const first = run();
    expect(run()).toEqual(first);
    // And the noise does something: not every decision of a flank-happy bot is the same one.
    expect(new Set(first.map((s) => s.split('/')[1])).size).toBeGreaterThan(1);
  });

  it('fights where it stands when no bearing the sweep tries is walkable', () => {
    const r = rig(committedTo('flank'));
    // A target far outside the arena: every flanking bearing lands off the navmesh.
    r.bot.blackboard.noteSighting(2, 400, 1.6, 400, 0, 560, 0);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');
    expect(r.bot.brain.goal).toBe('NONE');
  });
});

describe('the job the mode offers (M7)', () => {
  function target(over: Partial<ObjectiveTarget> = {}): ObjectiveTarget {
    return Object.assign(makeObjectiveTarget(), {
      id: 'flag-b',
      label: 'B',
      action: 'capture',
      x: AT.x + 12,
      y: AT.y,
      z: AT.z,
      radius: 2,
      priority: 0.35,
      ...over,
    });
  }

  it('is taken by a bot with nothing better to do', () => {
    const r = rig();
    r.setObjective(provider(target()).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('OBJECTIVE');
    expect(r.bot.brain.goal).toBe('OBJECTIVE');
    // Snapped to the navmesh cell, not to the raw flag position.
    expect(Math.hypot(r.bot.brain.goalX - (AT.x + 12), r.bot.brain.goalZ - AT.z)).toBeLessThan(4);
  });

  it('is reported to the debug panel whether or not it is taken', () => {
    const r = rig();
    r.setObjective(provider(target({ action: 'defuse', label: 'BOMB' })).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.objectiveId).toBe('flag-b');
    expect(r.bot.brain.objectiveLabel).toBe('BOMB');
    expect(r.bot.brain.objectiveAction).toBe('defuse');
  });

  it('is cleared from the panel when no mode is offering anything', () => {
    const r = rig();
    r.setObjective(provider(target()).provider);
    r.bot.brain.decide(r.bot);
    r.setObjective(null);
    r.bot.brain.decide(r.bot);
    expect([r.bot.brain.objectiveId, r.bot.brain.objectiveLabel, r.bot.brain.objectiveAction]).toEqual(['', '', '']);
  });

  it('is refused by a bot in contact when it is not worth breaking off for', () => {
    const r = rig();
    sees(r.bot, 10);
    r.setObjective(provider(target({ priority: 0.35 })).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');
  });

  it('pulls a bot out of a firefight when the priority earns it', () => {
    const r = rig();
    sees(r.bot, 10);
    r.setObjective(provider(target({ priority: 0.95 })).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('OBJECTIVE');
  });

  it('is asked before the target block, so a defender that only heard something still goes', () => {
    const r = rig();
    // Heard, not seen: this fell into SUPPRESS and returned, and five S&D rounds in a row
    // ended in a detonation with no defuse attempted.
    remembers(r.bot, 10, 1.0, 0.9);
    r.setObjective(provider(target({ priority: 0.95, action: 'defuse' })).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('OBJECTIVE');
  });

  it('reports an arrival every decision while the bot stands on it, and asks for no route', () => {
    const r = rig();
    const p = provider(target({ x: AT.x, z: AT.z, radius: 2 }));
    r.setObjective(p.provider);
    r.bot.brain.decide(r.bot);
    r.bot.brain.decide(r.bot);
    expect(p.arrivals).toBe(2);
    expect(r.bot.brain.state).toBe('OBJECTIVE');
    expect(r.bot.brain.goal).toBe('NONE');
  });

  it('does not count a target on another floor as arrived at', () => {
    const r = rig();
    const p = provider(target({ x: AT.x, z: AT.z, y: AT.y + 6, radius: 2 }));
    r.setObjective(p.provider);
    r.bot.brain.decide(r.bot);
    expect(p.arrivals).toBe(0);
  });

  it('lets a care package outrank the flag the bot was idly holding', () => {
    const r = rig();
    r.setObjective(provider(target({ id: 'flag', priority: 0.3 })).provider);
    r.setStreakObjective(provider(target({ id: 'package', label: 'CARE', priority: 0.8 })).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.objectiveId).toBe('package');
  });

  it('remembers the priority it was offered, and forgets it on reset (S3)', () => {
    const r = rig();
    r.setObjective(provider(target({ priority: 0.8 })).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.objectivePriority).toBe(0.8);
    r.setObjective(null);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.objectivePriority).toBe(0);
    r.setObjective(provider(target({ priority: 0.8 })).provider);
    r.bot.brain.decide(r.bot);
    r.bot.brain.reset();
    expect(r.bot.brain.objectivePriority).toBe(0);
  });

  describe('a badly hurt bot under fire on its way to the job (S3)', () => {
    /** On its way to a job of `priority`, then shot at: hurt (or not) and seeing (or not). */
    function underFire(priority: number, opts: { hurt?: boolean; seeing?: boolean; noCover?: boolean } = {}): Rig {
      const r = rig();
      r.setObjective(provider(target({ priority, x: AT.x + 30 })).provider);
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.state).toBe('OBJECTIVE');
      if (opts.noCover) {
        // One occupant per slot: `claim` releases whatever the same occupant held before.
        for (let slot = 0; slot < r.brain.cover.count; slot++) r.brain.cover.claim(slot, 1000 + slot);
      }
      if (opts.seeing ?? true) sees(r.bot, 10);
      else remembers(r.bot, 10, 1.0, 0.9);
      if (opts.hurt ?? true) r.bot.health.applyDamage(100);
      r.bot.brain.decide(r.bot);
      return r;
    }

    it('breaks for cover from a flag capture at priority 0.8', () => {
      const r = underFire(0.8);
      expect(r.bot.brain.state).toBe('SEEK_COVER');
      expect(r.bot.brain.goal).toBe('COVER');
    });

    it('never leaves a plant or a defuse, at 0.9 or at 0.95', () => {
      expect(underFire(0.9).bot.brain.state).toBe('OBJECTIVE');
      expect(underFire(0.95).bot.brain.state).toBe('OBJECTIVE');
    });

    it('keeps going when it is not hurt', () => {
      expect(underFire(0.8, { hurt: false }).bot.brain.state).toBe('OBJECTIVE');
    });

    it('keeps going when it is hurt but cannot see who did it', () => {
      expect(underFire(0.8, { seeing: false }).bot.brain.state).toBe('OBJECTIVE');
    });

    it('keeps going when there is no cover in range', () => {
      const r = underFire(0.8, { noCover: true });
      expect(r.bot.brain.state).toBe('OBJECTIVE');
      expect(r.bot.brain.coverSlot).toBe(-1);
    });
  });

  describe('weighing the odds before walking to a flag (S3b)', () => {
    /** A team-mate `metres` away, as `alliesNear` would count one inside its radius. */
    const mateAt = (metres: number) => (radius: number) => (metres <= radius ? 1 : 0);

    /** On its way to a job 20 m off, then two enemies in view; `decide` runs once more. */
    function outnumbered(over: Partial<ObjectiveTarget> = {}, setup: (r: Rig) => void = () => undefined): Rig {
      const r = rig();
      r.setObjective(provider(target({ priority: 0.8, action: 'capture', x: AT.x + 20, ...over })).provider);
      r.bot.brain.decide(r.bot);
      sees(r.bot, 10);
      r.bot.blackboard.visibleEnemies = 2;
      setup(r);
      r.bot.brain.decide(r.bot);
      return r;
    }

    it('does not walk on alone against two it can see', () => {
      const r = outnumbered();
      expect(r.bot.brain.state).not.toBe('OBJECTIVE');
      expect(r.brain.tally.summary().holds).toBe(1);
    });

    it('goes when a team-mate is within 15 m, and holds when the nearest is at 16 m', () => {
      expect(outnumbered({}, (r) => r.setAllies(mateAt(10))).bot.brain.state).toBe('OBJECTIVE');
      expect(outnumbered({}, (r) => r.setAllies(mateAt(16))).bot.brain.state).not.toBe('OBJECTIVE');
    });

    it('goes when it is already inside the ring', () => {
      expect(outnumbered({ x: AT.x + 2, radius: 2 }).bot.brain.state).toBe('OBJECTIVE');
    });

    it('counts the ring a metre wider than the radius', () => {
      // 2.5 m from a flag of radius 2 is inside radius + 1, so not held.
      expect(outnumbered({ x: AT.x + 2.5, radius: 2 }).bot.brain.state).toBe('OBJECTIVE');
    });

    it('forgets the action when the mode stops offering a job', () => {
      const r = outnumbered();
      expect(r.bot.brain.objectiveAct).toBe('capture');
      // Even odds, so the hold does not pre-empt the objective check that refreshes the job.
      r.bot.blackboard.visibleEnemies = 1;
      r.setObjective(null);
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.objectiveAct).toBe('');
      expect(r.bot.brain.objectiveInside).toBe(false);
    });

    it('comes to a contested flag anyway, where a team-mate is already standing (S3b)', () => {
      // Domination contests a zone at 0.95, the same band S3 never leaves a job in.
      expect(outnumbered({ priority: 0.95 }).bot.brain.state).toBe('OBJECTIVE');
      expect(outnumbered({ priority: 0.9 }).bot.brain.state).toBe('OBJECTIVE');
      // A quiet flag at 0.8 is still held back.
      expect(outnumbered({ priority: 0.8 }).bot.brain.state).not.toBe('OBJECTIVE');
    });

    it('never holds back a plant or a defuse', () => {
      expect(outnumbered({ action: 'plant' }).bot.brain.state).toBe('OBJECTIVE');
      expect(outnumbered({ action: 'defuse' }).bot.brain.state).toBe('OBJECTIVE');
    });

    it('goes once the enemy has been out of sight for 3.1 s', () => {
      const r = outnumbered({}, (rr) => {
        rr.bot.blackboard.hasLos = false;
        rr.bot.blackboard.sinceLos = 3.1;
      });
      expect(r.bot.brain.state).toBe('OBJECTIVE');
    });

    it('gives up holding after 28 decisions, and starts no new hold for the next 40', () => {
      const r = outnumbered();
      // The first held decision was in `outnumbered`; 27 more make 28.
      for (let i = 0; i < 27; i++) {
        r.bot.brain.decide(r.bot);
        expect(r.bot.brain.state, `held decision ${i + 2}`).not.toBe('OBJECTIVE');
      }
      for (let i = 0; i < 40; i++) {
        r.bot.brain.decide(r.bot);
        expect(r.bot.brain.state, `cooldown decision ${i + 1}`).toBe('OBJECTIVE');
      }
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.state).not.toBe('OBJECTIVE');
      const s = r.brain.tally.summary();
      expect(s.holdTimeouts).toBe(1);
      expect(s.holds).toBe(2);
    });

    it('resets the hold count when the odds even out', () => {
      const r = outnumbered();
      for (let i = 0; i < 20; i++) r.bot.brain.decide(r.bot);
      r.bot.blackboard.visibleEnemies = 1;
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.holdCount).toBe(0);
    });

    it('neither counts nor spends a hold when the target block decides nothing (S3b)', () => {
      const r = rig();
      r.setObjective(provider(target({ priority: 0.8, action: 'capture', x: AT.x + 20 })).provider);
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.state).toBe('OBJECTIVE');
      // Believed, past the SUPPRESS window, and off the navmesh: CALM rolls no flank and the
      // push finds no cell, so the target block decides nothing and there is no hold to count.
      r.bot.blackboard.noteSighting(2, 400, 1.6, 400, 0, 560, 0);
      r.bot.blackboard.hasLos = false;
      r.bot.blackboard.sinceLos = 2;
      r.bot.blackboard.confidence = 0.9;
      r.bot.blackboard.visibleEnemies = 2;
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.state).toBe('OBJECTIVE');
      expect(r.bot.brain.holdCount).toBe(0);
      expect(r.brain.tally.summary().holds).toBe(0);
    });

    it('starts the budget of 28 afresh once the situation has lapsed (S3b)', () => {
      const r = outnumbered();
      for (let i = 0; i < 3; i++) r.bot.brain.decide(r.bot);
      expect(r.bot.brain.holdCount).toBe(4);
      // The enemy goes stale: no hold this decision, and the count goes with it.
      r.bot.blackboard.sinceLos = 3.1;
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.state).toBe('OBJECTIVE');
      expect(r.bot.brain.holdCount).toBe(0);
      // Seen again: a hold of its own, the first of a fresh 28.
      sees(r.bot, 10);
      r.bot.blackboard.visibleEnemies = 2;
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.holdCount).toBe(1);
      expect(r.brain.tally.summary().holds).toBe(2);
    });

    it('clears all four fields on reset', () => {
      const r = outnumbered();
      r.bot.brain.holdCooldown = 5;
      r.bot.brain.reset();
      const b = r.bot.brain;
      expect([b.objectiveAct, b.objectiveInside, b.holdCount, b.holdCooldown]).toEqual(['', false, 0, 0]);
    });
  });

  it('keeps the job the mode offered when the streak offers less', () => {
    const r = rig();
    r.setObjective(provider(target({ id: 'flag', priority: 0.8 })).provider);
    r.setStreakObjective(provider(target({ id: 'package', priority: 0.3 })).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.objectiveId).toBe('flag');
  });
});

describe('asking for a route', () => {
  it('drops the path it is holding when there is nowhere to go', () => {
    const { bot } = rig();
    layPath(bot, [[AT.x + 4, AT.y, AT.z]]);
    bot.brain.requestPath(bot);
    expect(bot.path.count).toBe(0);
    expect(bot.brain.goal).toBe('NONE');
  });

  it('requests one when the goal is reachable, and records the replan', () => {
    const { bot } = rig();
    bot.brain.decide(bot);
    bot.brain.requestPath(bot);
    expect(bot.brain.replans).toBe(1);
    expect(bot.brain.goalCell).toBeGreaterThanOrEqual(0);
  });

  it('gives up on a goal the navmesh does not have a cell for', () => {
    const { bot } = rig();
    bot.brain.decide(bot);
    // Far outside the arena bounds.
    bot.brain.goalX = 5000;
    bot.brain.goalZ = 5000;
    bot.brain.requestPath(bot);
    expect(bot.brain.goal).toBe('NONE');
    expect(bot.brain.pathFailures).toBe(1);
    expect(bot.brain.replans).toBe(0);
  });

  it('asks for nothing while the path it has still leads to the goal', () => {
    const { bot } = rig();
    bot.brain.decide(bot);
    bot.brain.requestPath(bot);
    const cell = bot.brain.goalCell;
    bot.path.count = 2;
    bot.path.cursor = 0;
    bot.path.goalIndex = cell;
    bot.brain.requestPath(bot);
    expect(bot.brain.replans).toBe(1);
  });

  it('says nothing at all for a dead bot', () => {
    const { bot } = rig();
    bot.brain.decide(bot);
    bot.health.applyDamage(1000);
    bot.brain.requestPath(bot);
    expect(bot.brain.replans).toBe(0);
  });

  it('treats a goal in the cell it stands in as reached, and asks for no route', () => {
    const r = rig();
    const { bot } = r;
    engaged(r, 10);
    remembers(bot, 10, 2.0, 0.9);
    bot.brain.decide(bot);
    expect(bot.brain.goal).toBe('PUSH');
    layPath(bot, [[AT.x + 4, AT.y, AT.z]]);
    [bot.brain.goalX, bot.brain.goalY, bot.brain.goalZ] = [bot.px, bot.py, bot.pz];
    bot.brain.requestPath(bot);
    expect(bot.brain.goal).toBe('NONE');
    expect(bot.path.count).toBe(0);
    expect(r.brain.pathfinder.pending).toBe(0);
    expect([bot.brain.replans, bot.brain.pathFailures]).toEqual([0, 0]);
  });

  it('keeps a patrol goal it has reached, and withdraws the route it was still waiting for', () => {
    const r = rig();
    const { bot } = r;
    bot.brain.decide(bot);
    bot.brain.requestPath(bot);
    expect(r.brain.pathfinder.pending).toBe(1);
    [bot.brain.goalX, bot.brain.goalY, bot.brain.goalZ] = [bot.px, bot.py, bot.pz];
    bot.brain.requestPath(bot);
    expect(bot.brain.goal).toBe('PATROL');
    expect(r.brain.pathfinder.pending).toBe(0);
  });

  it('counts a failure and keeps a patrol goal to rotate it', () => {
    const { bot } = rig();
    bot.brain.decide(bot);
    expect(bot.brain.goal).toBe('PATROL');
    bot.brain.onPathFailed();
    expect(bot.brain.pathFailures).toBe(1);
    expect(bot.brain.goal).toBe('PATROL');
  });

  it('drops a tactical goal that could not be reached', () => {
    const r = rig();
    const { bot } = r;
    engaged(r, 10);
    remembers(bot, 10, 2.0, 0.9);
    bot.brain.decide(bot);
    expect(bot.brain.goal).toBe('PUSH');
    bot.brain.onPathFailed();
    expect(bot.brain.goal).toBe('NONE');
    expect(bot.brain.goalCell).toBe(-1);
  });
});

describe('steering a dead bot', () => {
  it('writes the aim and nothing else', () => {
    const { bot } = rig();
    bot.combat.aimYaw = 1.25;
    bot.combat.aimPitch = -0.2;
    bot.brain.state = 'DEAD';
    steerOnce(bot);
    const cmd = bot.lastCommand;
    expect(cmd.moveX).toBe(0);
    expect(cmd.moveZ).toBe(0);
    expect(cmd.buttons).toBe(0);
    expect(cmd.yaw).toBe(1.25);
    expect(cmd.pitch).toBe(-0.2);
    // The clock still runs: `stateTime` is how long the corpse has been one.
    expect(bot.brain.stateTime).toBeCloseTo(DT, 10);
  });

  it('does not count the sprint a bot died holding as a release', () => {
    const { bot } = rig();
    layPath(bot, [[AT.x, AT.y, AT.z - 30]]);
    bot.brain.state = 'PATROL';
    for (let i = 0; i < 60; i++) tick(bot, i);
    expect(bot.brain.sprintFlips).toBe(1);
    bot.brain.state = 'DEAD';
    steerOnce(bot);
    // Dying is not a change of mind, so the falling edge is never counted.
    expect(bot.brain.sprintFlips).toBe(1);
  });
});

describe('steering toward a path', () => {
  it('faces the way it is walking and pushes the stick forward', () => {
    const { bot } = rig();
    layPath(bot, [[AT.x, AT.y, AT.z - 10]]);
    bot.brain.state = 'PATROL';
    for (let i = 0; i < 40; i++) steerOnce(bot);
    const cmd = bot.lastCommand;
    // North is -Z, which is yaw 0 in this project's basis. A patrolling bot also scans, so
    // the facing wanders inside the 26-degree sweep rather than locking on the waypoint.
    expect(Math.abs(cmd.yaw)).toBeLessThan(0.6);
    expect(cmd.moveZ).toBeGreaterThan(0.9);
    // The sideways part is the scan, not a drift: the stick points at the waypoint in the
    // world while the body faces a few degrees off it, exactly as a human's would.
    expect(Math.abs(cmd.moveX)).toBeLessThan(0.25);
    expect(Math.hypot(cmd.moveX, cmd.moveZ)).toBeCloseTo(1, 6);
  });

  it('retires a waypoint it has arrived at', () => {
    const { bot } = rig();
    layPath(bot, [
      [AT.x, AT.y, AT.z - 0.2],
      [AT.x, AT.y, AT.z - 10],
    ]);
    bot.brain.state = 'PATROL';
    steerOnce(bot);
    expect(bot.path.cursor).toBe(1);
  });

  it('counts the ticks in which sprinting was even a question', () => {
    const { bot } = rig();
    layPath(bot, [[AT.x, AT.y, AT.z - 30]]);
    bot.brain.state = 'PATROL';
    for (let i = 0; i < 10; i++) steerOnce(bot);
    expect(bot.brain.travelTicks).toBe(10);
    bot.brain.state = 'ENGAGE';
    for (let i = 0; i < 10; i++) steerOnce(bot);
    expect(bot.brain.travelTicks).toBe(10);
  });

  it('holds the sprint through the band a cornering stick wobbles in (M13)', () => {
    const { bot } = rig();
    layPath(bot, [[AT.x, AT.y, AT.z - 30]]);
    bot.brain.state = 'PATROL';
    // Real ticks: the sprint needs the bot grounded, which only the controller can say.
    for (let i = 0; i < 60; i++) tick(bot, i);
    expect(isDown(bot.lastCommand.buttons, Btn.Sprint)).toBe(true);
    // One rising edge and no falling one over a whole second of travel. Before the Schmitt
    // trigger this was an edge per travelling bot-second and a mean sprint 0.48 s long.
    expect(bot.brain.sprintStarts).toBe(1);
    expect(bot.brain.sprintFlips).toBe(1);
    expect(bot.brain.sprintTicks).toBe(55);
    expect(bot.brain.travelTicks).toBe(60);
  });

  it('never sprints while shooting, nor on a route that is nearly over', () => {
    const { bot } = rig();
    layPath(bot, [[AT.x, AT.y, AT.z - 30]]);
    bot.brain.state = 'PATROL';
    for (let i = 0; i < 60; i++) tick(bot, i);
    expect(isDown(bot.lastCommand.buttons, Btn.Sprint)).toBe(true);

    bot.brain.state = 'PUSH';
    sees(bot, 10);
    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Sprint)).toBe(false);

    layPath(bot, [[bot.px, AT.y, bot.pz - 2]]);
    bot.brain.state = 'PATROL';
    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Sprint)).toBe(false);
  });

  it('presses jump on a cadence at the foot of a ledge, never holds it (M8)', () => {
    const { bot } = rig();
    // A waypoint a metre up and half a metre ahead: arrived in plan, not in height.
    layPath(bot, [[AT.x, AT.y + 1.0, AT.z - 0.5]]);
    bot.brain.state = 'PATROL';
    const pressed: number[] = [];
    for (let index = 1; index <= 26; index++) {
      // The controller is not stepped here, so the ground flag is stated rather than earned:
      // what is being pinned is the cadence, not the locomotion.
      bot.controller.sim.grounded = true;
      steerOnce(bot);
      if (isDown(bot.lastCommand.buttons, Btn.Jump)) pressed.push(index);
    }
    // Every twelfth tick, because a mantle fires on the press edge and a held button
    // climbs once and then does nothing at all.
    expect(pressed).toEqual([1, 13, 25]);
  });

  it('counts a climb where it lands, not where it was attempted', () => {
    const { bot } = rig();
    layPath(bot, [[AT.x, AT.y + 1.0, AT.z - 0.5]]);
    bot.brain.state = 'PATROL';
    steerOnce(bot);
    bot.path.clear();
    steerOnce(bot);
    // The bot never got up there, so the Depot verticality read-out must not claim it did.
    expect(bot.brain.climbsCompleted).toBe(0);
  });
});

describe('steering in a firefight', () => {
  it('arms the first burst once in every firing state, not when merely patrolling', () => {
    const { bot } = rig();
    sees(bot, 12);
    bot.blackboard.freshContact = true;
    bot.brain.state = 'OBJECTIVE';
    steerOnce(bot);
    expect(bot.combat.firstBursts).toBe(1);
    expect(bot.blackboard.freshContact).toBe(false);
    steerOnce(bot);
    expect(bot.combat.firstBursts).toBe(1);

    const patrol = rig().bot;
    sees(patrol, 12);
    patrol.blackboard.freshContact = true;
    patrol.brain.state = 'PATROL';
    steerOnce(patrol);
    expect(patrol.combat.firstBursts).toBe(0);
    expect(patrol.blackboard.freshContact).toBe(true);
    patrol.brain.state = 'ENGAGE';
    steerOnce(patrol);
    expect(patrol.combat.firstBursts).toBe(1);
    expect(patrol.blackboard.freshContact).toBe(false);
  });

  it('arms the first burst for a bot running to cover too, which still shoots on the way', () => {
    const { bot } = rig();
    sees(bot, 12);
    bot.blackboard.freshContact = true;
    bot.brain.state = 'SEEK_COVER';
    steerOnce(bot);
    expect(bot.combat.firstBursts).toBe(1);
    expect(bot.blackboard.freshContact).toBe(false);
  });

  it('aims at the target it can see', () => {
    const { bot } = rig();
    sees(bot, 12);
    bot.brain.state = 'ENGAGE';
    for (let i = 0; i < 60; i++) steerOnce(bot);
    // The target is due east, which is yaw -pi/2 in this basis.
    expect(bot.lastCommand.yaw).toBeLessThan(-1);
    expect(bot.lastCommand.yaw).toBeGreaterThan(-2);
  });

  it('shoots at a remembered position while suppressing, with no line of sight', () => {
    const r = rig();
    engaged(r, 12);
    remembers(r.bot, 12, 0.5, 0.9);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('SUPPRESS');
    // The reaction delay S6.3 specifies is paid by `Perception`, which is not running here.
    r.bot.blackboard.armReaction(0);
    let fired = 0;
    for (let i = 0; i < 180; i++) {
      steerOnce(r.bot);
      if (isDown(r.bot.lastCommand.buttons, Btn.Fire)) fired++;
    }
    // Three seconds of fire with the bursts and pauses the tier draws: SUPPRESS is the one
    // state that shoots without a line, which is what makes a lost contact cost the player.
    // S2 moves the first-burst draw out of a state transition and onto Perception's fresh-contact
    // flag. This rig writes its remembered target directly, so it spends neither of those draws.
    expect(fired).toBe(139);
  });

  it('holds its trigger with no target at all', () => {
    const { bot } = rig();
    bot.brain.state = 'ENGAGE';
    for (let i = 0; i < 60; i++) {
      steerOnce(bot);
      expect(isDown(bot.lastCommand.buttons, Btn.Fire)).toBe(false);
    }
  });

  it('strafes under a tier that rolls for it, and the dice are the same dice', () => {
    const { bot } = rig(DEFAULT_TIERS, 4242);
    sees(bot, 12);
    bot.brain.state = 'ENGAGE';
    let lateral = 0;
    for (let i = 0; i < 120; i++) {
      steerOnce(bot);
      if (Math.abs(bot.lastCommand.moveX) > 1e-6) lateral++;
    }
    // A fixed seed through the real Regular tier: this count moves if the number or the
    // order of `Rng` calls in `steer` moves, which is the failure hardest to see by eye.
    expect(lateral).toBe(55);
  });

  it('does not strafe under a tier that never rolls for it', () => {
    const { bot } = rig();
    sees(bot, 12);
    bot.brain.state = 'ENGAGE';
    for (let i = 0; i < 120; i++) {
      steerOnce(bot);
      expect(bot.lastCommand.moveX).toBe(0);
      expect(bot.lastCommand.moveZ).toBe(0);
    }
  });
});

describe('steering out of a crowd', () => {
  it('pushes away from a teammate standing on top of it', () => {
    const a = rig().bot;
    const b = rig().bot;
    b.spawn(AT.x + 0.5, AT.y, AT.z, 0);
    a.brain.state = 'ENGAGE';
    steerOnce(a, [a, b]);
    // Pushed west, away from the body to its east, with no path and no strafe in play.
    expect(a.lastCommand.moveX !== 0 || a.lastCommand.moveZ !== 0).toBe(true);
  });

  it('ignores a body that is far enough away, and a dead one on its feet', () => {
    const a = rig().bot;
    const b = rig().bot;
    b.spawn(AT.x + 3, AT.y, AT.z, 0);
    a.brain.state = 'ENGAGE';
    steerOnce(a, [a, b]);
    expect(a.lastCommand.moveX).toBe(0);
    expect(a.lastCommand.moveZ).toBe(0);

    b.spawn(AT.x + 0.5, AT.y, AT.z, 0);
    b.health.applyDamage(1000);
    steerOnce(a, [a, b]);
    expect(a.lastCommand.moveX).toBe(0);
    expect(a.lastCommand.moveZ).toBe(0);
  });
});

describe('the reload press', () => {
  it('is an edge held for exactly one tick', () => {
    const { bot } = rig();
    bot.weapons.weapon.mag = 0;
    bot.brain.decide(bot);
    expect(bot.brain.state).toBe('RELOAD');

    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Reload)).toBe(true);
    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Reload)).toBe(false);
    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Reload)).toBe(false);
  });

  it('is dropped once the reload it asked for is running', () => {
    const { bot } = rig();
    bot.weapons.weapon.mag = 0;
    bot.brain.decide(bot);
    bot.weapons.weapon.reloading = true;
    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Reload)).toBe(false);
    bot.weapons.weapon.reloading = false;
    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Reload)).toBe(false);
  });

  it('crouches to reload where nothing can see it', () => {
    const { bot } = rig();
    bot.brain.state = 'RELOAD';
    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Crouch)).toBe(true);
    bot.blackboard.hasLos = true;
    steerOnce(bot);
    expect(isDown(bot.lastCommand.buttons, Btn.Crouch)).toBe(false);
  });
});

describe('a bot that is not making progress', () => {
  it('abandons the path and rotates a patrol goal', () => {
    const { bot } = rig();
    bot.brain.decide(bot);
    const first = { x: bot.brain.goalX, z: bot.brain.goalZ };
    layPath(bot, [[AT.x, AT.y, AT.z - 30]]);
    bot.brain.state = 'PATROL';
    // Steered without ever advancing the controller: the bot stands still with a good path,
    // which is exactly what a bot wedged on a corner looks like from the follower's side.
    // Two windows, not one: the first closes against a mark that is still at the origin, so
    // the bot looks like it has crossed the map and only the second window can accuse it.
    for (let i = 0; i < 65; i++) steerOnce(bot);
    expect(bot.brain.stuckEvents).toBe(0);
    steerOnce(bot);
    expect(bot.brain.stuckEvents).toBe(1);
    expect(bot.path.count).toBe(0);
    expect(bot.brain.goal).toBe('PATROL');
    expect({ x: bot.brain.goalX, z: bot.brain.goalZ }).not.toEqual(first);
  });

  it('tally: files a stuck event as live, or as frozen while the countdown holds everybody still', () => {
    const live = rig();
    live.bot.brain.state = 'PATROL';
    layPath(live.bot, [[AT.x, AT.y, AT.z - 30]]);
    for (let i = 0; i < 66; i++) steerOnce(live.bot);
    expect(live.brain.tally.summary().stuckLive).toBe(1);
    expect(live.brain.tally.summary().stuckFrozen).toBe(0);

    const frozen = rig();
    Object.assign(frozen.brain, { frozen: () => true });
    frozen.bot.brain.state = 'PATROL';
    layPath(frozen.bot, [[AT.x, AT.y, AT.z - 30]]);
    for (let i = 0; i < 66; i++) steerOnce(frozen.bot);
    expect(frozen.brain.tally.summary().stuckFrozen).toBe(1);
    expect(frozen.brain.tally.summary().stuckLive).toBe(0);
  });

  it('drops a tactical goal instead of retrying the same route', () => {
    const r = rig();
    engaged(r);
    remembers(r.bot, 10, 2.0, 0.9);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.goal).toBe('PUSH');
    layPath(r.bot, [[AT.x, AT.y, AT.z - 30]]);
    for (let i = 0; i < 70; i++) steerOnce(r.bot);
    expect(r.bot.brain.stuckEvents).toBe(1);
    expect(r.bot.brain.goal).toBe('NONE');
  });

  it('is not called stuck while it has no path to be stuck on', () => {
    const { bot } = rig();
    bot.brain.state = 'PATROL';
    for (let i = 0; i < 120; i++) steerOnce(bot);
    expect(bot.brain.stuckEvents).toBe(0);
  });
});

describe('fighting from cover (bot AI plan, S5)', () => {
  /**
   * Hand the brain a firing slot without pinning the greybox's geometry.
   *
   * Which authored slot has a clear lean-out against which threat is `Cover.test.ts`'s
   * business, and the note at the top of this file keeps cover selection out of here on
   * purpose. What the brain does once it holds one is this file's business.
   */
  function offerFiringSlot(r: Rig, slot: number): { calls: number } {
    const record = { calls: 0 };
    Object.assign(r.brain.cover, {
      selectFiring: () => {
        record.calls++;
        return slot;
      },
    });
    return record;
  }

  /** Whether the slot the bot is holding still hides it. */
  function setProtects(r: Rig, protects: boolean): void {
    Object.assign(r.brain.cover, { protects: () => protects });
  }

  /** Shot at a moment ago with a fifth of its health gone: COVER scores 0.68 against HOLD's 0.62. */
  function underFire(r: Rig): void {
    engaged(r, 15);
    r.bot.health.applyDamage(r.bot.health.max * 0.2);
    r.bot.blackboard.sinceDamage = 0.5;
    sees(r.bot, 15);
  }

  /** A bot that has taken firing cover and is still hidden in it. */
  function inFiringCover(r: Rig): void {
    underFire(r);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.firingCover).toBe(true);
    setProtects(r, true);
    sees(r.bot, 15);
  }

  it('takes a slot it can shoot from when the scores pick COVER', () => {
    const r = rig();
    const offered = offerFiringSlot(r, 0);
    underFire(r);
    r.bot.brain.decide(r.bot);
    expect(offered.calls).toBe(1);
    expect(r.bot.brain.action).toBe('COVER');
    expect(r.bot.brain.state).toBe('SEEK_COVER');
    expect(r.bot.brain.goal).toBe('COVER');
    expect([r.bot.brain.firingCover, r.bot.brain.coverSlot, r.bot.brain.coverCooldown]).toEqual([true, 0, 28]);
    expect(r.brain.cover.slots[0]?.occupantId).toBe(r.bot.entityId);
  });

  it('falls through to the next action when there is nothing to fight from, and waits to ask again', () => {
    const r = rig();
    const offered = offerFiringSlot(r, -1);
    underFire(r);
    r.bot.brain.decide(r.bot);
    expect(offered.calls).toBe(1);
    expect(r.bot.brain.action).toBe('HOLD');
    expect(r.bot.brain.state).toBe('ENGAGE');
    expect(r.bot.brain.coverCooldown).toBe(6);
    for (let i = 0; i < 5; i++) {
      sees(r.bot, 15);
      r.bot.brain.decide(r.bot);
    }
    expect(offered.calls, 'still inside the retry wait').toBe(1);
    sees(r.bot, 15);
    r.bot.brain.decide(r.bot);
    expect(offered.calls).toBe(2);
  });

  it('works the slot it has instead of choosing all over again', () => {
    const r = rig();
    const offered = offerFiringSlot(r, 0);
    inFiringCover(r);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('SEEK_COVER');
    expect(r.bot.brain.firingCover).toBe(true);
    expect(offered.calls, 'the commitment decided, so nothing was scored').toBe(1);
  });

  it('gives the slot up after eight seconds of holding it', () => {
    const r = rig();
    offerFiringSlot(r, 0);
    inFiringCover(r);
    r.bot.brain.stateTime = 8;
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');
    expect(r.bot.brain.firingCover).toBe(false);
    expect(r.brain.cover.occupiedCount, 'the claim goes with the state').toBe(0);
  });

  it('gives up a slot it is still walking to twice as fast as one it is holding', () => {
    const walking = rig();
    offerFiringSlot(walking, 0);
    inFiringCover(walking);
    layPath(walking.bot, [
      [AT.x, AT.y, AT.z],
      [AT.x + 2, AT.y, AT.z],
    ]);
    expect(walking.bot.path.active, 'the rig has it on its way').toBe(true);
    walking.bot.brain.stateTime = 4;
    walking.bot.brain.decide(walking.bot);
    expect(walking.bot.brain.state).toBe('ENGAGE');

    const held = rig();
    offerFiringSlot(held, 0);
    inFiringCover(held);
    held.bot.brain.stateTime = 4;
    held.bot.brain.decide(held.bot);
    expect(held.bot.brain.state, 'four seconds is the walking limit, not the holding one').toBe('SEEK_COVER');
  });

  it('gives it up with nothing left to shoot', () => {
    const r = rig();
    offerFiringSlot(r, 0);
    inFiringCover(r);
    // Dry with no reserve in either slot (S5b), so neither the reload nor the pistol above has
    // anything to do and the commitment is what decides.
    for (const weapon of r.bot.weapons.inventory.all) {
      weapon.mag = 0;
      weapon.reserve = 0;
    }
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');
    expect(r.bot.brain.firingCover).toBe(false);
  });

  it('gives it up once the threat has come round the side of it', () => {
    const r = rig();
    offerFiringSlot(r, 0);
    inFiringCover(r);
    setProtects(r, false);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');
    expect(r.bot.brain.firingCover).toBe(false);
  });

  it('gives it up when the round is on the line', () => {
    const r = rig();
    offerFiringSlot(r, 0);
    inFiringCover(r);
    // Set by hand: the job runs at place 8 and the commitment at place 3, so a bot in cover
    // never refreshes this by itself. The override is the rule; its reachability is not.
    r.bot.brain.objectivePriority = 0.95;
    // `target` belongs to the M7 block, so the bomb is built here.
    const bomb = Object.assign(makeObjectiveTarget(), {
      id: 'bomb',
      label: 'A',
      action: 'plant',
      x: AT.x + 12,
      y: AT.y,
      z: AT.z,
      radius: 2,
      priority: 0.95,
    });
    r.setObjective(provider(bomb).provider);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('OBJECTIVE');
    expect(r.bot.brain.firingCover).toBe(false);
  });

  it('forgets the slot and the wait on reset', () => {
    const r = rig();
    offerFiringSlot(r, 0);
    inFiringCover(r);
    r.bot.brain.reset();
    expect([r.bot.brain.firingCover, r.bot.brain.coverCooldown]).toEqual([false, 0]);
  });

  it('offers COVER to the scores only while the wait is over', () => {
    const r = rig();
    offerFiringSlot(r, 0);
    underFire(r);
    r.bot.brain.decide(r.bot);
    const input = (r.bot.brain as unknown as { tacticalInput: { coverReady: boolean } }).tacticalInput;
    expect(input.coverReady, 'ready on the decision that took cover').toBe(true);
    r.bot.brain.stateTime = 8;
    sees(r.bot, 15);
    r.bot.brain.decide(r.bot);
    expect(input.coverReady, 'and not while the wait runs').toBe(false);
  });
});

describe('the pistol a bot draws (bot AI plan, S5b)', () => {
  /** Tick until the weapon system has settled, so `onSidearm` is the truth. */
  function settle(bot: Bot, from = 0): number {
    let i = from;
    for (; i < from + 90; i++) {
      tick(bot, i);
      if (!bot.swapping) break;
    }
    return i + 1;
  }

  /** A bot with the pistol out, engaged and seeing. */
  function onPistol(r: Rig): void {
    r.bot.weapons.inventory.requestSwap(1);
    settle(r.bot);
    expect(r.bot.onSidearm).toBe(true);
    engaged(r, 10);
  }

  /** The buttons the brain writes this tick. */
  function buttons(r: Rig): number {
    steerOnce(r.bot);
    return r.bot.lastCommand.buttons;
  }

  it('draws the pistol instead of reloading a dry rifle in a close fight', () => {
    const r = rig();
    engaged(r, 10);
    r.bot.weapons.weapon.mag = 0;
    r.bot.brain.decide(r.bot);
    const pressed = buttons(r);
    expect(isDown(pressed, Btn.Slot2)).toBe(true);
    expect(isDown(pressed, Btn.Reload), 'not both on one tick').toBe(false);
    expect(r.bot.brain.state, 'the swap spends the decision').toBe('ENGAGE');
  });

  it('still reloads a dry rifle when the target is far off', () => {
    const r = rig();
    engaged(r, 30);
    r.bot.weapons.weapon.mag = 0;
    r.bot.brain.decide(r.bot);
    expect(isDown(buttons(r), Btn.Slot2)).toBe(false);
    expect(['SEEK_COVER', 'RELOAD']).toContain(r.bot.brain.state);
  });

  it('keeps shooting the pistol rather than reloading it in front of a target', () => {
    const r = rig();
    onPistol(r);
    r.bot.weapons.weapon.mag = 1;
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');
    expect(isDown(buttons(r), Btn.Reload)).toBe(false);
  });

  it('reloads the pistol once the target has been out of sight for a while', () => {
    const r = rig();
    onPistol(r);
    const pistol = r.bot.weapons.inventory.at(1);
    if (pistol === undefined) throw new Error('no sidearm');
    pistol.mag = 1;
    remembers(r.bot, 10, 2, 0.9);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('RELOAD');
    expect(isDown(buttons(r), Btn.Reload)).toBe(true);
  });

  it('puts the rifle back when the pistol is empty', () => {
    const r = rig();
    onPistol(r);
    r.bot.weapons.weapon.mag = 0;
    r.bot.brain.decide(r.bot);
    expect(isDown(buttons(r), Btn.Slot1)).toBe(true);
  });

  it('stays on the pistol when the rifle has nothing left either', () => {
    const r = rig();
    const primary = r.bot.weapons.inventory.at(0);
    if (primary === undefined) throw new Error('no primary');
    primary.mag = 0;
    primary.reserve = 0;
    onPistol(r);
    r.bot.weapons.weapon.mag = 0;
    r.bot.brain.decide(r.bot);
    expect(isDown(buttons(r), Btn.Slot1)).toBe(false);
    expect(r.bot.onSidearm).toBe(true);
  });

  it('will not charge with a pistol in its hands', () => {
    // The same tier, the same range, the same target: with the rifle the bot closes, with the
    // pistol the scores have no PUSH to pick and it holds where it is (S5b, step 6).
    const rifle = rig(committedTo('push'), 1234, OPEN);
    engaged(rifle, 30);
    sees(rifle.bot, 30);
    rifle.bot.brain.decide(rifle.bot);
    expect(rifle.bot.brain.state).toBe('PUSH');

    const pistol = rig(committedTo('push'), 1234, OPEN);
    onPistol(pistol);
    sees(pistol.bot, 30);
    pistol.bot.brain.decide(pistol.bot);
    expect(pistol.bot.brain.action).toBe('HOLD');
    expect(pistol.bot.brain.state).toBe('ENGAGE');
  });

  it('presses a slot for exactly one tick', () => {
    const r = rig();
    engaged(r, 10);
    r.bot.weapons.weapon.mag = 0;
    r.bot.brain.decide(r.bot);
    expect(isDown(buttons(r), Btn.Slot2)).toBe(true);
    expect(isDown(buttons(r), Btn.Slot2), 'and not the tick after').toBe(false);
  });
});

describe('the slide into cover (bot AI plan, S5b)', () => {
  /** On the last leg of a run to cover, `metres` short of the point, sprinting for a while. */
  function closingIn(r: Rig, metres: number, state: 'SEEK_COVER' | 'PUSH' | 'OBJECTIVE' | 'FLANK' = 'SEEK_COVER'): void {
    // Real ticks first: the slide window asks whether the bot is on the ground, and only the
    // controller can say so once the bot has settled onto it.
    for (let i = 0; i < 10 && !r.bot.grounded; i++) tick(r.bot, i);
    expect(r.bot.grounded).toBe(true);
    sees(r.bot, 15);
    r.bot.brain.state = state;
    layPath(r.bot, [
      [AT.x, AT.y, AT.z],
      [AT.x + metres, AT.y, AT.z],
    ]);
    r.bot.path.cursor = r.bot.path.count - 1;
    r.bot.controller.sim.sprintHeldTime = 0.5;
    // At a sprint, which is what `canStartSlide` wants before it accepts a press. `speed` is
    // read off the velocity, so the velocity is what a test can set.
    r.bot.controller.sim.vx = DEFAULT_MOVEMENT_CONFIG.sprintSpeed;
    r.bot.controller.sim.vz = 0;
    r.bot.blackboard.sinceDamage = 0.5;
  }

  it('presses crouch and sprint once on the last few metres', () => {
    const r = rig();
    closingIn(r, 4);
    steerOnce(r.bot);
    const pressed = r.bot.lastCommand.buttons;
    expect(isDown(pressed, Btn.Crouch)).toBe(true);
    expect(isDown(pressed, Btn.Sprint)).toBe(true);
    // Held crouch cannot start a slide, so the press is not repeated the tick after.
    steerOnce(r.bot);
    expect(isDown(r.bot.lastCommand.buttons, Btn.Crouch), 'not two ticks running').toBe(false);
  });

  it('does not press outside the window, or from a standing start', () => {
    const near = rig();
    closingIn(near, 2);
    steerOnce(near.bot);
    expect(isDown(near.bot.lastCommand.buttons, Btn.Crouch), 'too close').toBe(false);

    const far = rig();
    closingIn(far, 8);
    steerOnce(far.bot);
    expect(isDown(far.bot.lastCommand.buttons, Btn.Crouch), 'too far').toBe(false);

    const walking = rig();
    closingIn(walking, 4);
    walking.bot.controller.sim.sprintHeldTime = 0.1;
    steerOnce(walking.bot);
    expect(isDown(walking.bot.lastCommand.buttons, Btn.Crouch), 'not sprinting yet').toBe(false);

    const cooling = rig();
    closingIn(cooling, 4);
    cooling.bot.controller.sim.slideCooldown = 0.8;
    steerOnce(cooling.bot);
    expect(isDown(cooling.bot.lastCommand.buttons, Btn.Crouch), 'the last slide is too recent').toBe(false);
  });

  it('slides only on the way to cover, not on a push or to a flag', () => {
    for (const state of ['PUSH', 'OBJECTIVE', 'FLANK'] as const) {
      const r = rig();
      closingIn(r, 4, state);
      steerOnce(r.bot);
      expect(isDown(r.bot.lastCommand.buttons, Btn.Crouch), state).toBe(false);
    }
  });

  it('does not slide while nobody is shooting at it and nothing is in sight', () => {
    const r = rig();
    closingIn(r, 4);
    r.bot.blackboard.sinceDamage = 5;
    r.bot.blackboard.hasLos = false;
    steerOnce(r.bot);
    expect(isDown(r.bot.lastCommand.buttons, Btn.Crouch)).toBe(false);
  });

  it('counts a slide the tick the body starts one', () => {
    const r = rig();
    closingIn(r, 4);
    expect(r.brain.tally.summary().slides).toBe(0);
    r.bot.controller.sim.slideActive = true;
    steerOnce(r.bot);
    expect(r.brain.tally.summary().slides).toBe(1);
    steerOnce(r.bot);
    expect(r.brain.tally.summary().slides, 'once per slide, not per tick').toBe(1);
  });
});

describe('the cover a bot is already walking to (bot AI plan, S5c-B repair)', () => {
  /** Count what `select` is asked, so churn is visible. */
  function countSelects(r: Rig): { calls: number } {
    const record = { calls: 0 };
    const index = r.brain.cover;
    const real = index.select.bind(index);
    Object.assign(index, {
      select: (...args: Parameters<typeof index.select>) => {
        record.calls++;
        return real(...args);
      },
    });
    return record;
  }

  /** Whether the slot the bot holds still hides it from the threat. */
  function setFacing(r: Rig, faces: boolean): void {
    Object.assign(r.brain.cover, { protects: () => faces });
  }

  /** A hurt bot with a target in sight, which is what sends it looking for cover. */
  function seeking(r: Rig): void {
    engaged(r, 10);
    r.bot.health.applyDamage(r.bot.health.max * 0.6);
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('SEEK_COVER');
    expect(r.bot.brain.coverSlot).toBeGreaterThanOrEqual(0);
    setFacing(r, true);
  }

  /** Put the bot `metres` from the cover goal it is walking to. */
  function standOff(r: Rig, metres: number): void {
    const brain = r.bot.brain;
    const dx = brain.goalX - r.bot.px;
    const dz = brain.goalZ - r.bot.pz;
    const len = Math.max(1e-6, Math.hypot(dx, dz));
    // Moved, not respawned: `spawn` would heal the bot and reset the brain under the test.
    r.bot.controller.sim.x = brain.goalX - (dx / len) * metres;
    r.bot.controller.sim.z = brain.goalZ - (dz / len) * metres;
  }

  it('keeps the slot while it is still closing on it', () => {
    const r = rig();
    seeking(r);
    const held = r.bot.brain.coverSlot;
    const selects = countSelects(r);
    for (let step = 4; step >= 2; step--) {
      standOff(r, step);
      sees(r.bot, 10);
      r.bot.brain.decide(r.bot);
    }
    expect(selects.calls, 'nothing was chosen again').toBe(0);
    expect(r.bot.brain.coverSlot).toBe(held);
  });

  it('chooses again the moment it stops closing', () => {
    const r = rig();
    seeking(r);
    const selects = countSelects(r);
    standOff(r, 4);
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);
    expect(selects.calls, 'the first step closed on it').toBe(0);
    // Standing still: no progress, so the slot is not worth insisting on.
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);
    expect(selects.calls).toBe(1);
  });

  it('stops asking once it has arrived', () => {
    const r = rig();
    seeking(r);
    const selects = countSelects(r);
    standOff(r, 0.4);
    for (let i = 0; i < 3; i++) {
      sees(r.bot, 10);
      r.bot.brain.decide(r.bot);
    }
    expect(selects.calls, 'a bot at its slot is working it, not choosing').toBe(0);
  });

  it('gives the slot up when the threat comes round it', () => {
    const r = rig();
    seeking(r);
    const selects = countSelects(r);
    standOff(r, 4);
    setFacing(r, false);
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);
    expect(selects.calls).toBe(1);
  });

  it('gives it up when the stuck detector drops the goal', () => {
    const r = rig();
    seeking(r);
    const selects = countSelects(r);
    standOff(r, 4);
    // What `updateStuck` does when a bot makes no headway: the path goes and the goal with it.
    r.bot.brain.goal = 'NONE';
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);
    expect(selects.calls, 'a dropped goal is not a slot worth keeping').toBe(1);
  });

  it('gives it up after eight seconds of trying', () => {
    const r = rig();
    seeking(r);
    const selects = countSelects(r);
    standOff(r, 4);
    r.bot.brain.stateTime = 8;
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);
    expect(selects.calls).toBe(1);
  });

  it('measures the approach from the claim, not from the slot before it', () => {
    const r = rig();
    seeking(r);
    // A metre from the first slot, so the approach the brain remembers is a metre.
    standOff(r, 1);
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);

    // The threat comes round, and the slot chosen instead is right across the map.
    const slots = r.brain.cover.slots;
    let far = 0;
    let farDist = -1;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (slot === undefined) continue;
      const d = Math.hypot(slot.x - r.bot.px, slot.z - r.bot.pz);
      if (d > farDist) {
        farDist = d;
        far = i;
      }
    }
    Object.assign(r.brain.cover, { select: () => far });
    setFacing(r, false);
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.coverSlot).toBe(far);

    setFacing(r, true);
    const selects = countSelects(r);
    const gap = Math.hypot(r.bot.brain.goalX - r.bot.px, r.bot.brain.goalZ - r.bot.pz);
    expect(gap, 'the fixture has to put the new slot further off than the old approach').toBeGreaterThan(4);
    // Two metres of progress towards the new slot. Judged against the metre the bot reached on
    // the slot before it, that reads as a bot that has stopped closing and the churn is back.
    standOff(r, gap - 2);
    sees(r.bot, 10);
    r.bot.brain.decide(r.bot);
    expect(selects.calls, 'the new claim was born stalled').toBe(0);
  });
});

describe('a bot under a squad order (bot AI plan, S7)', () => {
  /** A job the mode is offering at `priority`, twelve metres away. */
  function objectiveAt(priority: number): ObjectiveProvider {
    const job = Object.assign(makeObjectiveTarget(), {
      id: 'flag-b',
      label: 'B',
      action: 'capture',
      x: AT.x + 12,
      y: AT.y,
      z: AT.z,
      radius: 3,
      priority,
    });
    return { assign: () => job, onArrived: () => {} };
  }

  /** A FLANK order to a cell `metres` east of the bot, already arrived. */
  function flankOrder(r: Rig, metres: number): SquadOrder {
    const nav = r.brain.nav;
    const cell = nav.cellAtY(r.bot.px + metres, r.bot.py, r.bot.pz);
    expect(cell, 'the fixture needs a cell to send the bot to').toBeGreaterThanOrEqual(0);
    return { role: 'FLANK', targetId: 900, cell, startTick: 0, untilTick: 10_000 };
  }

  it('walks to the cell it was given, from a fight', () => {
    const r = rig();
    engaged(r, 12);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');
    r.setOrder(flankOrder(r, 8));
    sees(r.bot, 12);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('FLANK');
    expect(r.bot.brain.goal).toBe('FLANK');
    expect(r.bot.brain.goalX).toBeGreaterThan(r.bot.px + 4);
  });

  it('walks to it from a patrol as something to investigate, and not through a man it can see', () => {
    const r = rig();
    r.setOrder(flankOrder(r, 8));
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state, 'nothing in view: go and look').toBe('INVESTIGATE');
    expect(r.bot.brain.goal).toBe('INVESTIGATE');

    const other = rig();
    other.setOrder(flankOrder(other, 8));
    other.bot.brain.state = 'PATROL';
    sees(other.bot, 12);
    other.bot.brain.decide(other.bot);
    expect(other.bot.brain.state, 'contact first, then the corner').not.toBe('INVESTIGATE');
  });

  it('hands the order back on arrival and fights from there', () => {
    const r = rig();
    engaged(r, 12);
    r.setOrder(flankOrder(r, 0.8));
    sees(r.bot, 12);
    r.bot.brain.decide(r.bot);
    expect(r.released).toEqual([r.bot.entityId]);
    expect(r.brain.tally.summary().squadArrived).toBe(1);
    expect(r.brain.tally.summary().squadArrivedSeeing, 'it arrived with the man in sight').toBe(1);
    expect(r.bot.brain.state, 'at the cell it is a bot in a gunfight again').toBe('ENGAGE');
  });

  it('counts an arrival with nobody in sight as exactly that', () => {
    const r = rig();
    // Standing on the cell with no contact at all: the walk is over either way, and the
    // difference between the two counters is whether the manoeuvre found anybody.
    r.setOrder(flankOrder(r, 0.8));
    r.bot.brain.state = 'ENGAGE';
    r.bot.brain.decide(r.bot);
    const s = r.brain.tally.summary();
    expect(s.squadArrived).toBe(1);
    expect(s.squadArrivedSeeing).toBe(0);
  });

  it('refuses it when badly hurt, and when the magazine is dry', () => {
    const hurtRig = rig();
    engaged(hurtRig, 12);
    hurtRig.bot.health.applyDamage(hurtRig.bot.health.max * 0.7);
    hurtRig.setOrder(flankOrder(hurtRig, 8));
    sees(hurtRig.bot, 12);
    hurtRig.bot.brain.decide(hurtRig.bot);
    expect(hurtRig.bot.brain.state, 'survival outranks the plan').not.toBe('FLANK');

    // Dry with nobody in view: the magazine comes first, and the order waits a decision.
    // (Dry *with* somebody in view is S5b's sidearm, and that bot fights rather than reloads.)
    const dryRig = rig();
    dryRig.bot.weapons.weapon.mag = 0;
    dryRig.setOrder(flankOrder(dryRig, 8));
    dryRig.bot.brain.decide(dryRig.bot);
    expect(dryRig.bot.brain.state, 'a man with no rounds obeys nobody').toBe('RELOAD');
    expect(dryRig.bot.brain.goal).not.toBe('FLANK');
  });

  it('obeys it on a flag capture and refuses it on a plant (D3)', () => {
    for (const [priority, obeyed] of [
      [0.8, true],
      [0.9, false],
    ] as const) {
      const r = rig();
      engaged(r, 12);
      r.setObjective(objectiveAt(priority));
      // One decision with the job and no order, so the brain has taken the job on and knows
      // what it is worth; the order arrives after that, as it does in a match.
      sees(r.bot, 12);
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.objectivePriority, `priority ${priority}`).toBeCloseTo(priority, 5);

      r.setOrder(flankOrder(r, 8));
      sees(r.bot, 12);
      r.bot.brain.decide(r.bot);
      expect(r.bot.brain.state === 'FLANK', `priority ${priority}`).toBe(obeyed);
    }
  });

  it('does nothing with an order it has not been handed', () => {
    const r = rig();
    engaged(r, 12);
    // What the director passes before `startTick`: no order at all.
    r.setOrder(null);
    sees(r.bot, 12);
    r.bot.brain.decide(r.bot);
    expect(r.bot.brain.state).toBe('ENGAGE');
    expect(r.released).toEqual([]);
  });
});

describe('a bot holding the enemy for somebody else (bot AI plan, S7)', () => {
  function baseOrder(): SquadOrder {
    return { role: 'BASE', targetId: 900, cell: -1, startTick: 0, untilTick: 10_000 };
  }

  it('neither pushes nor flanks while it holds him, however keen it is', () => {
    for (const move of ['push', 'flank'] as const) {
      // The tier is certain to want it, and the open spawn is where a flank can be pathed to,
      // so only `holdsBase` can be what stops it.
      const keen = rig(committedTo(move), 1234, OPEN);
      engaged(keen, 24);
      sees(keen.bot, 24);
      keen.bot.brain.decide(keen.bot);
      expect(['PUSH', 'FLANK'], `${move}: the fixture has to produce the manoeuvre`).toContain(
        keen.bot.brain.state,
      );

      const held = rig(committedTo(move), 1234, OPEN);
      engaged(held, 24);
      held.setOrder(baseOrder());
      for (let i = 0; i < 20; i++) {
        sees(held.bot, 24);
        held.bot.brain.decide(held.bot);
        expect(['PUSH', 'FLANK'], `${move}, decision ${i}`).not.toContain(held.bot.brain.state);
      }
    }
  });

  it('keeps shooting at the doorway for four seconds, not for one and a half', () => {
    for (const [since, suppressing] of [
      [3.5, true],
      [4.1, false],
    ] as const) {
      const r = rig();
      engaged(r, 12);
      r.setOrder(baseOrder());
      const bb = r.bot.blackboard;
      bb.hasLos = false;
      bb.sinceLos = since;
      bb.confidence = 0.9;
      r.bot.brain.state = 'ENGAGE';
      r.bot.brain.decide(r.bot);
      // Read through a widening copy: the assignment above narrows the field's type, and the
      // question here is exactly whether `decide` moved it off that value.
      const after: string = r.bot.brain.state;
      expect(after === 'SUPPRESS', `${since}s`).toBe(suppressing);
    }
  });

  it('goes back to one and a half seconds the moment the order lapses', () => {
    const r = rig();
    engaged(r, 12);
    const bb = r.bot.blackboard;
    bb.hasLos = false;
    bb.sinceLos = 3.5;
    bb.confidence = 0.9;
    r.bot.brain.state = 'ENGAGE';
    r.bot.brain.decide(r.bot);
    const after: string = r.bot.brain.state;
    expect(after, 'with no order, 3.5 s is stale').not.toBe('SUPPRESS');
  });
});

describe('which way a bot leans out of cover (S5 repair)', () => {
  /** The lean state, private because nothing outside the brain steers a bot. */
  function peek(r: Rig): { strafeSide: number; peeking: boolean; peekTimer: number } {
    return r.bot.brain as unknown as { strafeSide: number; peeking: boolean; peekTimer: number };
  }

  it('starts the lean on the side the slot was chosen for, not the side it was strafing', () => {
    for (const side of [1, -1] as const) {
      const r = rig();
      Object.assign(r.brain.cover, { peekSide: () => side });
      r.bot.brain.coverSlot = 0;
      const state = peek(r);
      state.strafeSide = -side;
      state.peeking = false;
      state.peekTimer = 0;
      // What `addCoverWish` does on the tick a peek begins, without the rest of the steering.
      (r.bot.brain as unknown as { updatePeek(rate: number, duration: number): void }).updatePeek(2, 0.5);
      expect(state.peeking, 'the cadence turned the peek on').toBe(true);
      expect(state.strafeSide, `leaning ${side}`).toBe(side);
    }
  });

  it('takes the side once per slot, so a lean into a wall stays flipped', () => {
    const r = rig();
    Object.assign(r.brain.cover, { peekSide: () => 1 });
    r.bot.brain.coverSlot = 0;
    const state = peek(r);
    state.peeking = false;
    state.peekTimer = 0;
    const tick = (): void =>
      (r.bot.brain as unknown as { updatePeek(rate: number, duration: number): void }).updatePeek(2, 0.5);
    tick();
    expect(state.strafeSide).toBe(1);

    // `addCoverWish` flips away from a side it cannot step to. The next peek must not undo it.
    state.strafeSide = -1;
    state.peeking = false;
    state.peekTimer = 0;
    tick();
    expect(state.strafeSide, 'seeded once, not every second').toBe(-1);
  });

  it('keeps strafing the way it was when the slot has no side to give', () => {
    const r = rig();
    Object.assign(r.brain.cover, { peekSide: () => 0 });
    r.bot.brain.coverSlot = 0;
    const state = peek(r);
    state.strafeSide = -1;
    state.peeking = false;
    state.peekTimer = 0;
    (r.bot.brain as unknown as { updatePeek(rate: number, duration: number): void }).updatePeek(2, 0.5);
    expect(state.strafeSide).toBe(-1);
  });
});
