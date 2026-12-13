import { describe, expect, it } from 'vitest';
import { angleDelta } from '../core/MathUtil';
import { simCos, simSin, simTan } from '../core/SimMath';
import { loadMapCollision } from '../world/MapLoader';
import { DEPOT_MAP } from '../world/maps/depot';
import { FOUNDRY_MAP } from '../world/maps/foundry';
import {
  collidingSamples,
  COUNTDOWN_SECONDS,
  DIVE_SECONDS,
  EYE_HEIGHT,
  EYE_RADIUS,
  introSeconds,
  matchStartSeconds,
  planIntro,
  RETURN_SECONDS,
  sampleIntro,
  TOP_HOLD_SECONDS,
  type IntroPlan,
  type IntroPose,
} from './IntroPlan';

/**
 * The match intro's plan, on one map: the arithmetic `npm run intro` holds every map × mode ×
 * spawn to, pinned here on Foundry so a change to the dive's budgets or its geometry is a red
 * test before it is a red harness.
 *
 * No navmesh and no clock here since 2026-12-13: the dive is a fall through open air, so
 * nothing is routed and nothing is timed while planning.
 */

const COLLISION = loadMapCollision(FOUNDRY_MAP).collision;
const SPAWN = FOUNDRY_MAP.spawns[0]!;
const COMMON = {
  def: FOUNDRY_MAP,
  collision: COLLISION,
  spawn: SPAWN.position,
  spawnYaw: SPAWN.facingYaw,
  fovDeg: 60,
};

type Mode = 'TDM' | 'FFA' | 'KC' | 'DOM' | 'SND';

function planFor(modeId: Mode): IntroPlan {
  return planIntro({ ...COMMON, modeId, });
}

function pose(): IntroPose {
  return { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
}

function poseOf(segment: { at(u: number, out: IntroPose): void }, u: number): IntroPose {
  const out = pose();
  segment.at(u, out);
  return out;
}

function apart(a: IntroPose, b: IntroPose): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

describe('the freeze the intro sizes', () => {
  it('is the intro, the return blend and the countdown, derived from the map and the mode', () => {
    for (const modeId of ['TDM', 'FFA', 'KC', 'DOM', 'SND'] as const) {
      expect(matchStartSeconds(FOUNDRY_MAP, modeId)).toBeCloseTo(
        introSeconds(FOUNDRY_MAP, modeId) + RETURN_SECONDS + COUNTDOWN_SECONDS,
        9,
      );
    }
  });

  it('is the same in every mode now that nothing is toured', () => {
    // It used to run from 16.5 s in the deathmatch modes to 25.2 in Domination, because the
    // freeze was sized for a tour of the objectives. The dive visits none, so there is one
    // number — and the contract that matters is still that both sides derive it, not send it.
    const tdm = matchStartSeconds(FOUNDRY_MAP, 'TDM');
    expect(tdm).toBe(TOP_HOLD_SECONDS + DIVE_SECONDS + RETURN_SECONDS + COUNTDOWN_SECONDS);
    for (const modeId of ['FFA', 'KC', 'DOM', 'SND'] as const) {
      expect(matchStartSeconds(FOUNDRY_MAP, modeId)).toBe(tdm);
    }
  });

  it('is none in the Shooting Range', () => {
    // The range has never flown an intro, and the freeze was once sized for the flight it
    // skipped: sixteen seconds of GET READY on the testbed with nobody to get ready for.
    expect(matchStartSeconds(FOUNDRY_MAP, 'RANGE')).toBe(0);
  });
});

describe('the dive’s shape', () => {
  it('is the map held from above and then the fall, and nothing else', () => {
    const plan = planFor('TDM');
    expect(plan.segments.map((s) => s.kind)).toEqual(['top', 'dive']);
    expect(plan.segments[0]!.seconds).toBe(TOP_HOLD_SECONDS);
    expect(plan.segments[1]!.seconds).toBe(DIVE_SECONDS);
    expect(plan.seconds).toBeCloseTo(introSeconds(FOUNDRY_MAP, 'TDM'), 9);
    expect(plan.seconds).toBeCloseTo(plan.segments.reduce((t, s) => t + s.seconds, 0), 9);
  });

  it('holds the top motionless, and travels no metres doing it', () => {
    const top = planFor('TDM').segments[0]!;
    expect(apart(poseOf(top, 0), poseOf(top, 1))).toBe(0);
    expect(top.metres).toBe(0);
  });

  it('stands over the middle of the map, aimed at it rather than past it', () => {
    const plan = planFor('TDM');
    const b = FOUNDRY_MAP.navBounds;
    const centreX = (b.min.x + b.max.x) / 2;
    const centreZ = (b.min.z + b.max.z) / 2;

    // Where the aim ray meets the floor: forward is (-sin yaw, 0, -cos yaw) in three's yaw,
    // and it falls `height / tan(-pitch)` short of the camera's own ground point.
    const height = plan.top.y - b.min.y;
    const reach = height / simTan(-plan.top.pitch);
    const aimX = plan.top.x - simSin(plan.top.yaw) * reach;
    const aimZ = plan.top.z - simCos(plan.top.yaw) * reach;
    // The 2026-09-20 report on the phases this replaced was the map 30 to 150 degrees off
    // axis. The middle of the map is the middle of the frame, to the millimetre.
    expect(Math.hypot(aimX - centreX, aimZ - centreZ)).toBeLessThan(1e-6);
    expect(plan.top.pitch).toBeLessThan(0);
    expect(height).toBeGreaterThan(30);
  });

  it('lands on the player’s own eyes, standing where the freeze holds them', () => {
    const plan = planFor('SND');
    expect(plan.landing.x).toBe(SPAWN.position.x);
    expect(plan.landing.z).toBe(SPAWN.position.z);
    expect(plan.landing.y).toBeCloseTo(SPAWN.position.y + EYE_HEIGHT, 9);
    expect(plan.landing.pitch).toBe(0);
    // So the blend that follows the plan has nothing to do but end.
    const end = pose();
    plan.poseAt(plan.seconds, end);
    expect(apart(end, plan.landing)).toBeLessThan(1e-6);
  });

  it('never turns its heading, from the first frame to the last', () => {
    // The standing complaint about the pull-back this replaced was *"while climbing at 45
    // degrees, the camera continues to rotate"*. A camera on one heading cannot.
    const plan = planFor('DOM');
    const out = pose();
    for (let i = 0; i <= 40; i++) {
      plan.poseAt((plan.seconds * i) / 40, out);
      expect(Math.abs(angleDelta(out.yaw, SPAWN.facingYaw))).toBeLessThan(1e-9);
    }
  });

  it('levels the look-down before it arrives, and falls the whole way', () => {
    const plan = planFor('TDM');
    const dive = plan.segments[1]!;
    const start = poseOf(dive, 0);
    const end = poseOf(dive, 1);
    expect(start.pitch).toBeCloseTo(plan.top.pitch, 9);
    expect(end.pitch).toBeCloseTo(0, 9);

    // Through the middle it looks at the landing rather than levelling off early. Measured in
    // the browser, a straight ease to level had the lens 15.5 degrees below the horizon while
    // the camera was still 41 m up, which frames the sky and not the map it is falling into.
    for (const u of [0.3, 0.45, 0.6]) {
      const here = poseOf(dive, u);
      const flat = Math.hypot(plan.landing.x - here.x, plan.landing.z - here.z);
      const atLanding = Math.atan2(plan.landing.y - here.y, flat);
      expect(Math.abs(angleDelta(here.pitch, atLanding))).toBeLessThan((2 * Math.PI) / 180);
      // And that aim is steep, because the camera is still high up.
      expect(here.pitch).toBeLessThan((-25 * Math.PI) / 180);
    }
    // Nearly level with a little of the fall left, exactly level at the end.
    expect(Math.abs(poseOf(dive, 0.95).pitch)).toBeLessThan((12 * Math.PI) / 180);
    // Monotonic descent: the bow arcs out over the map, it does not climb back up.
    let previous = start.y;
    for (let i = 1; i <= 40; i++) {
      const here = poseOf(dive, i / 40).y;
      expect(here).toBeLessThan(previous + 1e-9);
      previous = here;
    }
    expect(dive.metres).toBeGreaterThan(apart(plan.top, plan.landing) - 1e-9);
  });

  it('hands the top to the dive without a jump, and holds at both ends of time', () => {
    const plan = planFor('DOM');
    expect(apart(poseOf(plan.segments[1]!, 0), plan.top)).toBeLessThan(1e-9);

    const a = pose();
    const b = pose();
    plan.poseAt(TOP_HOLD_SECONDS - 1e-4, a);
    plan.poseAt(TOP_HOLD_SECONDS + 1e-4, b);
    expect(apart(a, b)).toBeLessThan(0.1);

    const before = pose();
    plan.poseAt(-1, before);
    expect(apart(before, plan.top)).toBeLessThan(1e-9);
    const beyond = pose();
    plan.poseAt(plan.seconds + 5, beyond);
    expect(apart(beyond, plan.landing)).toBeLessThan(1e-6);
  });
});

describe('what the harness checks, on one map', () => {
  it('plans the same path twice from the same input, sample for sample', () => {
    const a = sampleIntro(planFor('DOM'), 0.5);
    const b = sampleIntro(planFor('DOM'), 0.5);
    expect(a.length).toBe(b.length);
    // Exact equality: the planner is pure `shared/` maths with no clock and no RNG.
    expect(a).toEqual(b);
  });

  it('samples both segments and starts exactly on the first pose', () => {
    const plan = planFor('SND');
    const samples = sampleIntro(plan, 0.5);
    for (const segment of plan.segments) {
      // At least 65 per segment, so the motionless top is still visited.
      expect(samples.filter((s) => s.segment === segment.kind).length).toBeGreaterThanOrEqual(65);
    }
    const first = samples[0]!;
    expect(first.t).toBe(0);
    expect(Math.hypot(first.x - plan.top.x, first.y - plan.top.y, first.z - plan.top.z)).toBeLessThan(1e-9);
  });

  it('keeps the eye clear of the world from every spawn, in every mode', () => {
    for (const modeId of ['TDM', 'FFA', 'KC', 'DOM', 'SND'] as const) {
      for (const spawn of FOUNDRY_MAP.spawns) {
        const plan = planIntro({
          ...COMMON,
          spawn: spawn.position,
          spawnYaw: spawn.facingYaw,
          modeId,
        });
        expect(collidingSamples(plan, COLLISION, 0.25, EYE_RADIUS)).toEqual([]);
      }
    }
  });

  it('is never handed a freeze to fit, so nothing can shrink the camera behind its back', () => {
    // M17 C2 inverted this: the freeze is derived from the intro, and the planner used to be
    // told the freeze as well -- a second source for a number it had already decided. The dive
    // takes the map, the mode, the spawn and the lens, and that is all; a caller whose freeze
    // disagrees has a bug `matchStartSeconds` would have told it about.
    const plan = planIntro({ ...COMMON, modeId: 'DOM' });
    expect(plan.seconds).toBe(TOP_HOLD_SECONDS + DIVE_SECONDS);
    expect(matchStartSeconds(FOUNDRY_MAP, 'DOM')).toBeGreaterThan(plan.seconds);
  });
});

describe('a spawn that stands under a roof', () => {
  // Depot's six covered spawn zones, the reason `clearEntry` exists: the slab over them is at
  // six metres, and before it the dive went through the roof 4 to 10 cm deep on thirty of the
  // harness's 349 plans. Foundry has no such spawn, so the case is pinned here.
  const collision = loadMapCollision(DEPOT_MAP).collision;

  function planAt(spawn: (typeof DEPOT_MAP.spawns)[number]): IntroPlan {
    return planIntro({
      def: DEPOT_MAP,
      collision,
      spawn: spawn.position,
      spawnYaw: spawn.facingYaw,
      fovDeg: 60,
      modeId: 'TDM',
    });
  }

  const plans = DEPOT_MAP.spawns.map(planAt);
  const roofed = plans.filter((p) => p.entryMetres > 0);
  const open = plans.filter((p) => p.entryMetres === 0);

  it('is on this map, and is the minority of it', () => {
    // If the map changes so that none is covered, this suite is testing nothing and should
    // say so rather than pass quietly.
    expect(roofed.length).toBeGreaterThan(0);
    expect(open.length).toBeGreaterThan(0);
  });

  it('comes down just outside the roof and ducks in, rather than through it', () => {
    for (const plan of roofed) {
      // Just outside the lip, not a detour round the building.
      expect(plan.entryMetres).toBeLessThan(6);
      expect(collidingSamples(plan, collision, 0.25, EYE_RADIUS)).toEqual([]);
      expect(plan.seconds).toBe(TOP_HOLD_SECONDS + DIVE_SECONDS);
    }
  });

  it('is already at eye height when it ducks in, so the last stretch is under the lip', () => {
    for (const plan of roofed) {
      const dive = plan.segments[1]!;
      expect(poseOf(dive, 0.99).y).toBeCloseTo(plan.landing.y, 1);
      // And it still ends on the player, not beside them.
      const end = pose();
      plan.poseAt(plan.seconds, end);
      expect(apart(end, plan.landing)).toBeLessThan(1e-6);
    }
  });

  it('takes no detour at all where there is open sky', () => {
    for (const plan of open) {
      expect(collidingSamples(plan, collision, 0.25, EYE_RADIUS)).toEqual([]);
    }
  });
});
