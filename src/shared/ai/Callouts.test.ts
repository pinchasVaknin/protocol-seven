import { describe, expect, it } from 'vitest';
import { Callouts, type CalloutBot, type CalloutDeps } from './Callouts';
import type { BotTier } from '../core/Vocabulary';

/**
 * What one bot tells the others, late and not quite right — pinned.
 *
 * Three properties are the stage. A heard position arrives **late**, by the speaker's tier and
 * not the listener's. It arrives **wrong**, by a couple of metres, and the point that arrives is
 * the one that was sent — move the man afterwards and the message does not follow him. And it
 * arrives as a place to look at, never as a target: a listener who already has a man of his own
 * is told nothing, because a voice that could redirect somebody mid-fight would be worth more
 * than the fight.
 *
 * The rest is housekeeping that has to hold anyway: the pool is fixed, a dead or departed
 * listener's message dies with him, and one seed gives one sequence of calls (R4).
 */

const TICK = 1 / 60;

interface Spy {
  sent: number;
  lost: number;
  dropped: number;
  used: number;
}

interface Heard {
  x: number;
  y: number;
  z: number;
  calls: number;
}

/** A mutable stand-in for a bot: exactly what a callout may read, plus what it heard. */
interface Bot extends CalloutBot {
  entityId: number;
  team: 'A' | 'B';
  px: number;
  py: number;
  pz: number;
  health: { alive: boolean };
  tierName: BotTier;
  heard: Heard;
  blackboard: {
    hasLos: boolean;
    losHeld: number;
    hasKnownTarget: boolean;
    lastKnownX: number;
    lastKnownFeetY: number;
    lastKnownZ: number;
    noteInvestigate(x: number, y: number, z: number): void;
  };
}

function bot(over: Partial<Omit<Bot, 'blackboard' | 'heard'>> = {}, belief: Partial<Bot['blackboard']> = {}): Bot {
  const heard: Heard = { x: 0, y: 0, z: 0, calls: 0 };
  return {
    entityId: 1,
    team: 'A',
    px: 0,
    py: 0,
    pz: 0,
    health: { alive: true },
    tierName: 'REGULAR',
    ...over,
    heard,
    blackboard: {
      hasLos: false,
      losHeld: 0,
      hasKnownTarget: false,
      lastKnownX: 20,
      lastKnownFeetY: 1,
      lastKnownZ: 20,
      ...belief,
      noteInvestigate(x: number, y: number, z: number): void {
        heard.x = x;
        heard.y = y;
        heard.z = z;
        heard.calls++;
      },
    },
  };
}

/** The bot that does the talking: a man in view, held long enough to be worth saying. */
function speaker(over: Partial<Omit<Bot, 'blackboard' | 'heard'>> = {}): Bot {
  return bot({ entityId: 1, ...over }, { hasLos: true, losHeld: 1, hasKnownTarget: true });
}

function rig(seed = 1234): { calls: Callouts; spy: Spy } {
  const spy: Spy = { sent: 0, lost: 0, dropped: 0, used: 0 };
  const deps: CalloutDeps = {
    seed,
    tally: {
      noteCalloutSent(): void {
        spy.sent++;
      },
      noteCalloutLost(): void {
        spy.lost++;
      },
      noteCalloutDropped(): void {
        spy.dropped++;
      },
      noteCalloutUsed(): void {
        spy.used++;
      },
    },
  };
  return { calls: new Callouts(deps), spy };
}

/**
 * Run tick by tick, which is how the director drives it.
 *
 * From tick 1, like a match: tick 0 is a multiple of the calling period, and a round on the
 * tick before anybody has moved is not a thing the game ever does.
 */
function run(calls: Callouts, bots: readonly Bot[], until: number, from = 1): void {
  for (let tick = from; tick <= until; tick++) calls.step(tick, bots);
}

describe('a bot telling its friends where somebody is (bot AI plan, S6b)', () => {
  it('says nothing until the speaker has held him in view for half a second', () => {
    const { calls, spy } = rig();
    const quick = speaker();
    quick.blackboard.losHeld = LOS_SHORT;
    const mate = bot({ entityId: 2, px: 5 });
    run(calls, [quick, mate], 30);
    expect(spy.sent, 'a glimpse is not a callout').toBe(0);

    quick.blackboard.losHeld = 0.5;
    run(calls, [quick, mate], 60, 31);
    expect(spy.sent).toBeGreaterThan(0);
  });

  it('arrives on the tick the speaker tier says and not before', () => {
    for (const [tier, delay] of [
      ['RECRUIT', 96],
      ['REGULAR', 72],
      ['HARDENED', 54],
      ['VETERAN', 36],
    ] as const) {
      const { calls } = rig();
      const talker = speaker({ tierName: tier });
      const mate = bot({ entityId: 2, px: 5 });
      // The round of calling happens on tick 15; the message is due 15 + delay.
      run(calls, [talker, mate], 15 + delay - 1);
      expect(mate.heard.calls, `${tier} before its time`).toBe(0);
      calls.step(15 + delay, [talker, mate]);
      expect(mate.heard.calls, `${tier} on time`).toBe(1);
    }
  });

  it('names a point near where the man was, never exactly where', () => {
    const { calls } = rig();
    const talker = speaker({ tierName: 'VETERAN' });
    const mate = bot({ entityId: 2, px: 5 });
    run(calls, [talker, mate], 15 + 36);
    expect(mate.heard.calls).toBe(1);
    const dx = Math.abs(mate.heard.x - 20);
    const dz = Math.abs(mate.heard.z - 20);
    expect(dx).toBeLessThanOrEqual(1);
    expect(dz).toBeLessThanOrEqual(1);
    expect(dx + dz, 'a perfect call is the telepathy this stage exists to remove').toBeGreaterThan(0);
    expect(mate.heard.y, 'feet, not eyes: this point is resolved to a navmesh cell').toBe(1);
  });

  it('is wronger in a recruit mouth than in a veteran one', () => {
    const spreadOf = (tier: BotTier): number => {
      let worst = 0;
      for (let seed = 1; seed <= 40; seed++) {
        const { calls } = rig(seed);
        const talker = speaker({ tierName: tier });
        const mate = bot({ entityId: 2, px: 5 });
        run(calls, [talker, mate], 15 + 96);
        if (mate.heard.calls === 0) continue;
        worst = Math.max(worst, Math.abs(mate.heard.x - 20), Math.abs(mate.heard.z - 20));
      }
      return worst;
    };
    const recruit = spreadOf('RECRUIT');
    const veteran = spreadOf('VETERAN');
    expect(veteran).toBeLessThanOrEqual(1);
    expect(recruit).toBeLessThanOrEqual(3);
    expect(recruit, 'the recruit is the one who gets the corner wrong').toBeGreaterThan(veteran);
  });

  it('loses about one call in ten', () => {
    const { calls, spy } = rig(99);
    const talker = speaker();
    const mates = [bot({ entityId: 2, px: 1 }), bot({ entityId: 3, px: 2 }), bot({ entityId: 4, px: 3 })];
    const all = [talker, ...mates];
    // 90 ticks of cooldown between rounds, three listeners a round: 2,000-odd draws.
    for (let round = 0; round < 700; round++) {
      const tick = round * 90 + 15;
      calls.step(tick, all);
      // Deliver and free the pool again before the next round.
      run(calls, all, tick + 100, tick + 1);
    }
    expect(spy.sent).toBeGreaterThan(2000);
    const rate = spy.lost / spy.sent;
    expect(rate, `${(rate * 100).toFixed(1)}%`).toBeGreaterThan(0.08);
    expect(rate, `${(rate * 100).toFixed(1)}%`).toBeLessThan(0.12);
    expect(spy.dropped, 'the pool was never asked for more than it has').toBe(0);
  });

  it('delivers the point it sent, wherever the man has gone since', () => {
    const { calls } = rig();
    const talker = speaker();
    const mate = bot({ entityId: 2, px: 5 });
    calls.step(15, [talker, mate]);
    // The man walks across the map, and the speaker watches him do it. The message in flight
    // is a message about where he was.
    talker.blackboard.lastKnownX = -40;
    talker.blackboard.lastKnownZ = -40;
    run(calls, [talker, mate], 15 + 72, 16);
    expect(mate.heard.calls).toBe(1);
    expect(Math.abs(mate.heard.x - 20)).toBeLessThanOrEqual(2.2);
    expect(Math.abs(mate.heard.z - 20)).toBeLessThanOrEqual(2.2);
  });

  it('tells nobody out of earshot, on the other side, or dead', () => {
    const { calls, spy } = rig();
    const talker = speaker();
    const far = bot({ entityId: 2, px: 31 });
    const enemy = bot({ entityId: 3, px: 2, team: 'B' });
    const corpse = bot({ entityId: 4, px: 3, health: { alive: false } });
    run(calls, [talker, far, enemy, corpse], 15 + 72);
    expect(spy.sent, 'nobody was in earshot on this side and alive').toBe(0);
    expect([far.heard.calls, enemy.heard.calls, corpse.heard.calls]).toEqual([0, 0, 0]);
  });

  it('asks both halves of the question a held sighting is', () => {
    // A real blackboard zeroes the hold the moment line of sight breaks, so these two states
    // cannot both be wrong at once in a match. `canSpeak` asks anyway rather than leaning on an
    // invariant that lives in another file.
    const { calls, spy } = rig();
    const blind = speaker();
    blind.blackboard.hasLos = false;
    blind.blackboard.losHeld = 1;
    const corpse = speaker({ entityId: 3, health: { alive: false } });
    const mate = bot({ entityId: 2, px: 5 });
    run(calls, [blind, corpse, mate], 30);
    expect(spy.sent, 'neither a man who cannot see nor a man who is dead says anything').toBe(0);
  });

  it('says nothing to a man who has his own, and nothing to a man who has gone', () => {
    const { calls, spy } = rig();
    const talker = speaker();
    const busy = bot({ entityId: 2, px: 5 }, { hasKnownTarget: true });
    const leaver = bot({ entityId: 3, px: 6 });
    calls.step(15, [talker, busy, leaver]);
    expect(spy.sent).toBe(2);
    // One of them walks off the roster between the call and its arrival.
    run(calls, [talker, busy], 15 + 72, 16);
    expect(busy.heard.calls, 'he is already looking at somebody').toBe(0);
    expect(leaver.heard.calls).toBe(0);
    expect(spy.used, 'two messages arrived and neither could be used').toBe(0);
  });

  it('holds its tongue for ninety ticks after it has spoken', () => {
    const { calls, spy } = rig();
    const talker = speaker();
    const mate = bot({ entityId: 2, px: 5 });
    run(calls, [talker, mate], 89);
    expect(spy.sent, 'one call, not six rounds of them').toBe(1);
    run(calls, [talker, mate], 120, 90);
    expect(spy.sent).toBe(2);
  });

  it('keeps a fixed pool and drops what will not fit', () => {
    const { calls, spy } = rig();
    // Nine talkers, each of them hearing the others: eight listeners a round, and the delay is
    // long enough that six rounds are in flight at once.
    const crowd: Bot[] = [];
    for (let id = 1; id <= 9; id++) {
      const member = speaker({ entityId: id, px: id });
      crowd.push(member);
    }
    run(calls, crowd, 200);
    expect(calls.pending, 'the pool is the pool').toBeLessThanOrEqual(64);
    expect(spy.dropped, 'a full pool drops the newest and says so').toBeGreaterThan(0);
    // Nothing arrived: every one of them has a man of his own, which is the other half of the
    // rule. The messages still took their slots and gave them back on their due tick.
    expect(countArrived(crowd)).toBe(0);
    expect(spy.used).toBe(0);
  });

  it('gives one seed one sequence of calls', () => {
    const fromSeed = (): Array<[number, number, number]> => {
      const { calls } = rig(7777);
      const talker = speaker({ tierName: 'HARDENED' });
      const mates = [bot({ entityId: 2, px: 1 }), bot({ entityId: 3, px: 2 })];
      const all = [talker, ...mates];
      run(calls, all, 400);
      return mates.map((m) => [m.heard.calls, round4(m.heard.x), round4(m.heard.z)]);
    };
    expect(fromSeed()).toEqual(fromSeed());
  });

  it('hands a squad order the same error it would get the voice wrong by (S7)', () => {
    const { calls } = rig(4242);
    const worst = { RECRUIT: 0, VETERAN: 0 };
    for (let draw = 0; draw < 400; draw++) {
      worst.RECRUIT = Math.max(worst.RECRUIT, Math.abs(calls.jitter('RECRUIT')));
      worst.VETERAN = Math.max(worst.VETERAN, Math.abs(calls.jitter('VETERAN')));
    }
    expect(worst.VETERAN).toBeLessThanOrEqual(1);
    expect(worst.RECRUIT).toBeLessThanOrEqual(3);
    expect(worst.RECRUIT, 'a recruit order is as vague as a recruit shout').toBeGreaterThan(1);
  });

  it('forgets everything in flight on reset', () => {
    const { calls } = rig();
    const talker = speaker();
    const mate = bot({ entityId: 2, px: 5 });
    calls.step(15, [talker, mate]);
    expect(calls.pending).toBe(1);
    calls.reset();
    expect(calls.pending).toBe(0);
    // The tick that message was due on, and nothing else, so no new round confuses the point.
    calls.step(15 + 72, [talker, mate]);
    expect(mate.heard.calls, 'a message thrown away does not arrive').toBe(0);
    // And the cooldown went with it: the next round calls again rather than waiting out the
    // ninety ticks it owed before the reset.
    calls.step(90, [talker, mate]);
    expect(calls.pending).toBe(1);
  });
});

/** Just under half a second of held line of sight, in seconds. */
const LOS_SHORT = 0.5 - TICK;

function countArrived(bots: readonly Bot[]): number {
  let n = 0;
  for (const b of bots) n += b.heard.calls;
  return n;
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}
