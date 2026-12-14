import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { angleDelta } from '../../shared/core/MathUtil';
import {
  planIntro,
  RETURN_SECONDS,
  type IntroPlan,
  type IntroPose,
} from '../../shared/cinematic/IntroPlan';
import { loadMapCollision } from '../../shared/world/MapLoader';
import { FOUNDRY_MAP } from '../../shared/world/maps/foundry';
import type { MatchWorld } from '../MatchWorld';
import { FOV_DEG, IntroCamera } from './IntroCamera';

/**
 * The match intro's camera (M15, Phase C), pinned before unit C1's refactor.
 *
 * The plan itself is `shared/cinematic/IntroPlan`'s and is tested there; what is pinned here is
 * what this file adds to it — the one-shot eligibility, the blend back to the rig and the
 * plan, and the lens that travels with them. Each case builds its own reference plan from the
 * same inputs the camera is given, so the expected pose at any `t` is known exactly rather
 * than approximated.
 */

// ===================================== the world it reads =====================================

// No navmesh here since the dive replaced the three phases: it falls through open air, so
// nothing is routed and the bake (and the clock it timed itself with) is not needed to plan.
const COLLISION = loadMapCollision(FOUNDRY_MAP).collision;
const SPAWN = FOUNDRY_MAP.spawns[0]!.position;
const SPAWN_YAW = FOUNDRY_MAP.spawns[0]!.facingYaw;

interface FakeFlow {
  currentPhase: string;
  round: number;
  phaseSecondsTotal: number;
  phaseSecondsRemaining: number;
  shortenWarmup(seconds: number): void;
  asked: number[];
}

interface Harness {
  world: MatchWorld;
  flow: FakeFlow;
  camera: IntroCamera;
  rig: THREE.PerspectiveCamera;
  /** A plan built from the identical inputs, so the expected pose at `t` is exact. */
  plan: IntroPlan;
  poseAt(t: number): IntroPose;
}

/** `authoritative: false` is the networked case, where `shortenWarmup` does nothing. */
function harness(
  options: { modeId?: string; total?: number; authoritative?: boolean } = {},
): Harness {
  const modeId = options.modeId ?? 'TDM';
  const total = options.total ?? 16.5;
  const authoritative = options.authoritative ?? true;

  const flow: FakeFlow = {
    currentPhase: 'WARMUP',
    round: 1,
    phaseSecondsTotal: total,
    phaseSecondsRemaining: total,
    asked: [],
    shortenWarmup(seconds: number): void {
      this.asked.push(seconds);
      if (authoritative) this.phaseSecondsRemaining = seconds;
    },
  };

  const world = {
    match: { flow, inWarmupArena: false, mode: { id: modeId } },
    map: { def: FOUNDRY_MAP, collision: COLLISION },
    player: { sim: { x: SPAWN.x, y: SPAWN.y, z: SPAWN.z, yaw: SPAWN_YAW } },
  } as unknown as MatchWorld;

  const plan = planIntro({
    def: FOUNDRY_MAP,
    collision: COLLISION,
    modeId: modeId as never,
    spawn: { x: SPAWN.x, y: SPAWN.y, z: SPAWN.z },
    spawnYaw: SPAWN_YAW,
    fovDeg: FOV_DEG,
  });

  const rig = new THREE.PerspectiveCamera(90, 1, 0.1, 500);
  rig.position.set(4, 1.6, -7);
  rig.rotation.set(0.1, 0.8, 0, 'YXZ');

  return {
    world,
    flow,
    camera: new IntroCamera(),
    rig,
    plan,
    poseAt(t: number): IntroPose {
      const out: IntroPose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
      plan.poseAt(t, out);
      return out;
    },
  };
}

/** Put the freeze clock at `t` seconds into the timeline, then ask for the frame. */
function frameAt(h: Harness, t: number): THREE.PerspectiveCamera | null {
  h.flow.phaseSecondsRemaining = h.flow.phaseSecondsTotal - t;
  return h.camera.cameraFor(h.world, h.rig, 16 / 9);
}

/**
 * The timeline position the camera actually read.
 *
 * `total - remaining` does not round-trip exactly, so a test that wants the pose at the frame
 * it just asked for has to ask the clock the same question the camera did.
 */
function clockT(h: Harness): number {
  return h.flow.phaseSecondsTotal - h.flow.phaseSecondsRemaining;
}

/** The blend the file applies, over the return only: the opening is a cut. */
function smooth(u: number): number {
  const c = u < 0 ? 0 : u > 1 ? 1 : u;
  return c * c * (3 - 2 * c);
}

// ======================================== the DOM stub ========================================

type Handler = (event: unknown) => void;

const handlers = new Map<string, Set<Handler>>();

/** How many listeners of `type` are registered right now. */
function listenerCount(type: string): number {
  return handlers.get(type)?.size ?? 0;
}

beforeEach(() => {
  handlers.clear();
  const stub = {
    addEventListener(type: string, handler: Handler): void {
      let set = handlers.get(type);
      if (set === undefined) {
        set = new Set<Handler>();
        handlers.set(type, set);
      }
      set.add(handler);
    },
    removeEventListener(type: string, handler: Handler): void {
      handlers.get(type)?.delete(handler);
    },
  };
  (globalThis as { window?: unknown }).window = stub;
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

// ======================================== eligibility =========================================

describe('when the intro plays at all', () => {
  it('plays over the round-one freeze', () => {
    const h = harness();
    expect(frameAt(h, 0)).not.toBeNull();
    expect(h.camera.active).toBe(true);
  });

  it.each([
    ['the phase is not the freeze', { currentPhase: 'LIVE' }],
    ['this is not round one', { round: 2 }],
  ])('refuses once and for all when %s', (_name, patch) => {
    const h = harness();
    Object.assign(h.flow, patch);
    expect(frameAt(h, 0)).toBeNull();
    expect(h.camera.active).toBe(false);

    // No second chance at it: the freeze coming back does not start an intro.
    h.flow.currentPhase = 'WARMUP';
    h.flow.round = 1;
    expect(frameAt(h, 0)).toBeNull();
    expect(h.camera.active).toBe(false);
  });

  it('refuses in the warmup arena and on the range', () => {
    const arena = harness();
    (arena.world.match as unknown as { inWarmupArena: boolean }).inWarmupArena = true;
    expect(frameAt(arena, 0)).toBeNull();

    const range = harness({ modeId: 'RANGE' });
    expect(frameAt(range, 0)).toBeNull();
  });

  it('listens for nothing at all: no key shortens it and no key skips it', () => {
    // Holding Space ran the flyover at six times speed, and any key used to cut it short.
    // Both were answers to an intro that doubled as a loading screen; the pictures do that
    // job now and end when the map is in, so there is nothing here to sit out.
    const h = harness();
    frameAt(h, 0);
    expect(listenerCount('keydown')).toBe(0);
    expect(listenerCount('keyup')).toBe(0);

    h.camera.reset();
    expect(h.camera.active).toBe(false);
    // A reset world plans afresh rather than carrying the old plan over.
    expect(frameAt(h, 0)).not.toBeNull();
  });

  it('forgets everything when a different world arrives mid-flight', () => {
    const h = harness();
    frameAt(h, 2);
    const other = harness();
    // The second world's own camera object is the same one; the world identity is what changed.
    const cam = h.camera.cameraFor(other.world, h.rig, 16 / 9);
    expect(cam).not.toBeNull();
    // It restarted: the new world's clock reads zero, so the camera is back at the top of the
    // dive rather than wherever the old plan had got to two seconds in.
    const restarted = other.poseAt(0);
    expect(cam!.position.y).toBeCloseTo(restarted.y, 6);
    expect(cam!.position.y).toBeGreaterThan(h.poseAt(2).y);
  });
});

// ========================================= the blends =========================================

describe('the blend back, and the cut in', () => {
  it('opens on the plan rather than on the rig — the first in-world frame is the map', () => {
    // It used to ease out of the rig over 0.35 s. From seventy metres up that reads as the
    // camera being fired into the sky and turning round, so the opening is a cut.
    const h = harness();
    const cam = frameAt(h, 0)!;
    const pose = h.poseAt(clockT(h));
    expect(cam.position.y).toBeCloseTo(pose.y, 9);
    expect(cam.position.y).toBeGreaterThan(h.rig.position.y + 20);
    expect(cam.fov).toBe(FOV_DEG);
    expect(cam.aspect).toBe(16 / 9);
    // The yaw still turns the short way from the rig's, which at weight one lands on the plan's.
    expect(cam.rotation.y).toBeCloseTo(h.rig.rotation.y + angleDelta(h.rig.rotation.y, pose.yaw), 9);
  });

  it('is the plan, and the plan lens, through the whole flight', () => {
    const h = harness();
    const cam = frameAt(h, 2)!;
    const pose = h.poseAt(clockT(h));
    const rig = h.rig.position;
    // The weight is one, and the blend is still evaluated rather than short-circuited, so the
    // answer is `a + (b - a)` — which is the plan's pose to within an ulp, not bit for bit.
    expect(cam.position.x).toBe(rig.x + (pose.x - rig.x) * 1);
    expect(cam.position.y).toBe(rig.y + (pose.y - rig.y) * 1);
    expect(cam.position.z).toBe(rig.z + (pose.z - rig.z) * 1);
    expect(cam.position.x).toBeCloseTo(pose.x, 12);
    expect(cam.position.z).toBeCloseTo(pose.z, 12);
    expect(cam.rotation.x).toBe(h.rig.rotation.x + (pose.pitch - h.rig.rotation.x) * 1);
    expect(cam.fov).toBe(FOV_DEG);
    expect(cam.rotation.order).toBe('YXZ');
  });

  it('holds the last pose and eases back to the rig over the return', () => {
    const h = harness();
    const planEnd = h.plan.seconds;
    const cam = frameAt(h, planEnd + RETURN_SECONDS / 2)!;
    const w = 1 - smooth((clockT(h) - planEnd) / RETURN_SECONDS);
    // The pose is pinned where the plan ended; only the weight moves now.
    const pose = h.poseAt(planEnd);
    expect(cam.position.x).toBe(h.rig.position.x + (pose.x - h.rig.position.x) * w);
    expect(cam.position.z).toBe(h.rig.position.z + (pose.z - h.rig.position.z) * w);
    expect(cam.fov).toBe(h.rig.fov + (FOV_DEG - h.rig.fov) * w);
  });

  it('gives the frame back to the rig when the return is over, once and for all', () => {
    const h = harness();
    expect(frameAt(h, h.plan.seconds + RETURN_SECONDS)).toBeNull();
    expect(h.camera.active).toBe(false);
    // Rewinding the clock does not bring it back.
    expect(frameAt(h, 1)).toBeNull();
  });
});
