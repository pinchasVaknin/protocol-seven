/**
 * Movement integration: friction, acceleration, and the collision pass.
 *
 * `dt` is the constant from Loop.ts. Nothing in this file reads a frame delta.
 * All scratch state is module-level so the per-tick path allocates nothing (S4.7).
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { DT } from '../core/Loop';
import {
  makeGroundProbe,
  makeMoveOutput,
  type CollisionWorld,
  type MoveOutput,
} from '../world/CollisionWorld';
import type { MovementConfig } from './MovementConfig';
import type { PlayerSim } from './PlayerState';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const moveOut = makeMoveOutput();
const stepRise = makeMoveOutput();
const stepForward = makeMoveOutput();
const stepDrop = makeMoveOutput();
const probe = makeGroundProbe();

const DEBUG_CONTACT_CAP = 16;

/**
 * How far the capsule must actually rise before a step-up is worth attempting, metres.
 *
 * An absolute floor rather than a fraction of `stepHeight`: see `tryStepUp`. Small
 * enough that a 5 cm kerb under a low ceiling still steps, large enough that a capsule
 * pinned flush against a wall does not run three extra sweeps every tick to discover it
 * cannot move.
 */
const MIN_STEP_RISE = 0.04;

/**
 * How much of the requested move must be *lost* before a step-up is even attempted (round 3).
 *
 * The round-2 gate was "achieved less than desired by a millimetre", which is not a test for
 * an obstacle — it is a test for having touched anything at all. Walking on a ramp trips it
 * every few ticks from ordinary de-penetration jitter, and sliding along a wall trips it
 * permanently. Measured against a flat step, a wall and an 18° ramp, the three cases separate
 * cleanly and with a wide margin:
 *
 * ```
 *                      achieved / desired      climbed
 *   real step               0.00 - 0.39      0.25 - 0.51 m
 *   wall, 45° into it       0.77 - 0.97      0.005 m
 *   ramp, walking up        0.91 - 0.99      0.05 - 0.11 m
 * ```
 *
 * A step stops you; a wall and a ramp shave you. 0.5 sits in the gap with room either side.
 *
 * It only speaks for a step met near head-on: at an angle the body keeps sliding along the
 * face and loses less than half. Those are `tryStepUp`'s second attempt, taken per contact.
 */
const STEP_BLOCKED_FRACTION = 0.5;

/**
 * Speed toward an obstacle's face below which the body is walking beside it, not at it, m/s.
 *
 * Zero in exact arithmetic for a command parallel to the face; this is the room for the
 * de-penetration residue. Anything that steers into the face at all clears it.
 */
const STEP_INTO_SPEED = 0.02;

/**
 * Contact capture for the collision visualiser. Off by default and costing one
 * branch per pass when off; the debug overlay flips `capture` on.
 */
export const movementDebug = {
  capture: false,
  count: 0,
  normals: new Float32Array(DEBUG_CONTACT_CAP * 3),
  points: new Float32Array(DEBUG_CONTACT_CAP * 3),
};
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * Ground friction, applied to what the player is NOT asking for.
 *
 * The obvious implementation — scale the whole velocity down every tick, then
 * accelerate back toward the target — has a terminal speed of `groundAccel / friction`
 * regardless of the target. With the brief's 60 and 12 that is 5.0 m/s, which silently
 * caps sprint (6.9) and tactical sprint (8.2) and makes the whole speed table in S5.1
 * unreachable. That is a real inconsistency in the brief; see PLAN.md.
 *
 * So friction is decomposed against the commanded direction:
 *
 *   - the component across the command always gets full friction, which is what makes
 *     changing direction crisp rather than skatey;
 *   - the component along the command only loses the *excess* above the target speed,
 *     so a slide-jump's 8 m/s bleeds back to sprint speed at the friction rate while
 *     ordinary running reaches exactly the number in the config;
 *   - with no command at all, everything is "across" and the player stops at the
 *     friction rate, which is the behaviour the constant was chosen for.
 *
 * `wishX/wishZ` must be unit length or zero.
 */
export function applyFriction(
  sim: PlayerSim,
  cfg: MovementConfig,
  wishX: number,
  wishZ: number,
  wishSpeed: number,
): void {
  const speed = Math.hypot(sim.vx, sim.vz);
  if (speed < 1e-5) {
    sim.vx = 0;
    sim.vz = 0;
    return;
  }

  const commanded = (wishX !== 0 || wishZ !== 0) && wishSpeed > 0;
  if (!commanded) {
    sim.vx = bleed(speed, cfg) * (sim.vx / speed);
    sim.vz = bleed(speed, cfg) * (sim.vz / speed);
    return;
  }

  const along = sim.vx * wishX + sim.vz * wishZ;
  let acrossX = sim.vx - wishX * along;
  let acrossZ = sim.vz - wishZ * along;

  const acrossSpeed = Math.hypot(acrossX, acrossZ);
  if (acrossSpeed > 1e-5) {
    const scale = bleed(acrossSpeed, cfg) / acrossSpeed;
    acrossX *= scale;
    acrossZ *= scale;
  } else {
    acrossX = 0;
    acrossZ = 0;
  }

  let forward = along;
  if (forward > wishSpeed) {
    forward = wishSpeed + bleed(forward - wishSpeed, cfg);
  } else if (forward < 0) {
    // Running backwards relative to the command: friction helps the turn.
    forward = -bleed(-forward, cfg);
  }

  sim.vx = wishX * forward + acrossX;
  sim.vz = wishZ * forward + acrossZ;
}

/**
 * Add speed toward `wish` up to `wishSpeed`, never past it.
 *
 * The `addSpeed <= 0` early-out is what bounds the whole movement system: a player
 * already moving at 8 m/s out of a slide gains nothing by holding forward in the air,
 * so momentum is preserved but never compounded (brief S5.2).
 */
export function accelerate(
  sim: PlayerSim,
  wishX: number,
  wishZ: number,
  wishSpeed: number,
  accel: number,
): void {
  if (wishSpeed <= 0) return;
  const current = sim.vx * wishX + sim.vz * wishZ;
  const addSpeed = wishSpeed - current;
  if (addSpeed <= 0) return;
  let amount = accel * DT;
  if (amount > addSpeed) amount = addSpeed;
  sim.vx += wishX * amount;
  sim.vz += wishZ * amount;
}

/**
 * Hard-limit horizontal speed.
 *
 * Acceleration alone does not bound speed once a surface is involved: sliding along a
 * wall with the stick held diagonally leaves the along-wish component free to reach
 * the full cap while the velocity actually parallel to the wall is `cap / cos(theta)`.
 * At sprint speed that is a scruffy 7.5 m/s; at tactical sprint it is 9.6, which breaks
 * the bound in S5.2 outright.
 *
 * The limit passed in is `max(speedCap, speedBeforeAccelerating)`, so momentum the
 * player already had — a slide-jump landing at 8 m/s — is left for friction to bleed
 * off, and only *gaining* speed past the cap is forbidden.
 */
export function clampHorizontalSpeed(sim: PlayerSim, limit: number): void {
  const speed = Math.hypot(sim.vx, sim.vz);
  if (speed <= limit || speed < 1e-5) return;
  const scale = limit / speed;
  sim.vx *= scale;
  sim.vz *= scale;
}

/** True when a capsule of `height` fits at this position without intersecting geometry. */
export function capsuleFits(
  world: CollisionWorld,
  cfg: MovementConfig,
  x: number,
  y: number,
  z: number,
  height: number,
): boolean {
  return !world.overlapCapsule(x, y, z, cfg.capsuleRadius, height);
}

/**
 * Move the capsule by its current velocity and resolve collisions.
 *
 * Horizontal and vertical are integrated separately. That decomposition is what makes
 * step-up, ground detection and slope handling tractable: the horizontal pass follows
 * the ground plane, the vertical pass owns gravity and the ceiling, and each knows
 * exactly which contacts it is allowed to interpret as "floor".
 */
export function integrateMotion(sim: PlayerSim, cfg: MovementConfig, world: CollisionWorld): void {
  const r = cfg.capsuleRadius;
  const h = sim.capsuleHeight;

  sim.wasGrounded = sim.grounded;
  sim.steppedUp = false;
  sim.blockedHorizontally = false;
  if (movementDebug.capture) movementDebug.count = 0;

  const startX = sim.x;
  const startY = sim.y;
  const startZ = sim.z;

  // ---- horizontal, projected onto the ground plane -----------------------
  const dx = sim.vx * DT;
  const dz = sim.vz * DT;
  const slopeDy = groundPlaneDy(sim, dx, dz);

  world.moveCapsule(startX, startY, startZ, dx, slopeDy, dz, r, h, moveOut);
  let hx = moveOut.x;
  let hy = moveOut.y;
  let hz = moveOut.z;
  let horizontalContacts: MoveOutput = moveOut;

  const desired = Math.hypot(dx, dz);
  const achieved = Math.hypot(hx - startX, hz - startZ);
  sim.blockedHorizontally = desired > 1e-4 && achieved < desired - 1e-3;

  if (tryStepUp(sim, cfg, world, achieved)) {
    hx = stepDrop.x;
    hy = stepDrop.y;
    hz = stepDrop.z;
    horizontalContacts = stepForward;
  }

  sim.x = hx;
  sim.y = hy;
  sim.z = hz;
  projectVelocity(sim, horizontalContacts, false);
  if (movementDebug.capture) captureContacts(horizontalContacts);

  const impactSpeed = -sim.vy;
  integrateVertical(sim, cfg, world);
  adoptSteppedGround(sim, world);
  snapToGround(sim, cfg, world);

  // ---- landing -----------------------------------------------------------
  sim.justLanded = false;
  if (sim.grounded && !sim.wasGrounded) {
    sim.justLanded = true;
    sim.landImpact = impactSpeed > 0 ? impactSpeed : 0;
  }
}

/** Initial upward velocity that reaches `jumpHeight` under `gravity`. */
export function jumpVelocity(cfg: MovementConfig): number {
  return Math.sqrt(2 * cfg.gravity * cfg.jumpHeight);
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * One tick of friction on a scalar speed. Below `stopSpeed` the drop goes linear so
 * the player actually reaches zero instead of asymptotically creeping.
 */
function bleed(speed: number, cfg: MovementConfig): number {
  const control = speed < cfg.stopSpeed ? cfg.stopSpeed : speed;
  const next = speed - control * cfg.friction * DT;
  return next <= 0 ? 0 : next;
}

/**
 * The vertical part of a horizontal step, so the capsule follows the surface instead of
 * driving into it: no bumping up ramps, no launching off the top of one, and no phantom
 * airtime on the way down. Zero unless the body is standing on something walkable.
 */
function groundPlaneDy(sim: PlayerSim, dx: number, dz: number): number {
  if (!sim.grounded || sim.groundNy <= 0.2 || sim.vy > 0) return 0;
  let slopeDy = -(dx * sim.groundNx + dz * sim.groundNz) / sim.groundNy;
  const limit = Math.hypot(dx, dz) * 1.5;
  if (slopeDy > limit) slopeDy = limit;
  if (slopeDy < -limit) slopeDy = -limit;
  return slopeDy;
}

/**
 * Step-up: silent, no vault animation (S5.1).
 *
 * Rise, advance, drop. Returns true when the sequence found somewhere better than walking
 * into the obstacle did, in which case `stepDrop` holds the landing and `stepForward` holds
 * the contacts to project against. Reads the horizontal pass's result out of `moveOut`, and
 * the start position off `sim`, which the caller has not written yet.
 *
 * The `rise` gate was `> stepHeight * 0.5` and is now an absolute minimum (post-M8). The
 * old test scaled with the config, so raising `stepHeight` to clear taller obstacles also
 * raised the *ceiling* the capsule had to have free above it before a step was attempted —
 * which made the setting fight itself, and under a low soffit or a container lip it refused
 * to step over things it had just been retuned to step over. What actually matters is that
 * the capsule got far enough up to have a chance of clearing the obstacle, and a few
 * centimetres is that.
 *
 * ## The forward probe is a radius, not a tick (round 2)
 *
 * Post-M8 raised `stepHeight` to 0.5 m and the report came back "still getting stuck on
 * small stairs". The height was never the problem. This is rise, advance, drop — which is
 * the classic three-sweep step-up, and the classic version works on an **axis-aligned box**
 * whose bottom is flat: nudge it 7 cm forward over the step and 7 cm of its underside is
 * already above the tread, so the drop lands on the tread.
 *
 * A capsule's bottom is a hemisphere, and it is only over a tread once its *centre* has
 * passed the lip — which takes a full `capsuleRadius`, 0.35 m. A walking tick advances
 * 0.075 m. So the old sequence raised the capsule, shuffled it 7 cm (still 27 cm short of
 * the edge), dropped it, and the descending hemisphere clipped the step's top corner. That
 * corner's contact normal is about 27° off vertical — steeper than `maxSlopeDeg`, so it is
 * a *wall*, so de-penetration pushed the capsule back off it and down to the floor. Net
 * horizontal progress: zero. And because the sequence then reported `steppedUp` and
 * restored the velocity the collision had killed, it did that silently, every tick, for as
 * long as the player held forward. That is the bug, and it is why the ledges that snagged
 * were exactly the ones between `groundSnapDist` and hip height.
 *
 * The advance is therefore `max(what the player asked for, radius + skin)`: the probe is
 * asking "is there a tread up here", and that question cannot be answered from 27 cm short
 * of it. The pop is bounded by the radius, happens once per obstacle rather than per tick,
 * and is the same thing every engine that steps a capsule does.
 *
 * The acceptance test gained the missing half of its job with it. "Came back down onto
 * walkable ground" was never sufficient — the floor the player was already standing on
 * satisfies it — so it now also has to have *got somewhere*, measured after the drop rather
 * than before it.
 *
 * ## What that cost, and the two gates that pay it back (round 3)
 *
 * A radius-long probe is a *query*, and round 2 let its answer become the *move*. Whenever
 * the sequence was attempted and accepted, the capsule advanced up to 0.355 m in one tick —
 * and it was attempted whenever the horizontal pass lost so much as a millimetre. Sliding
 * diagonally along a wall loses a millimetre on every tick forever, so it fired on every
 * tick forever: measured, **20.6 m/s** against a flat wall at a walk speed of 4.6, and 7.3
 * up an 18° ramp. That is the "wall-strafing super speed" report and it is entirely this.
 *
 * Two gates, because the two bad cases fail for different reasons and neither test catches
 * both:
 *
 *  - **`STEP_BLOCKED_FRACTION`** — a step *stops* you, a wall or a ramp only shaves you. The
 *    measured separation is 0.39 against 0.77, so half the requested distance is the gate.
 *    This is what excludes ramps, which do genuinely gain height and would otherwise pass
 *    any climb test.
 *  - **an actual climb** — the landing must be above where the capsule started by more than
 *    `MIN_STEP_RISE`. This is what excludes walls, which block hard enough to pass the first
 *    gate when you run at them steeply but climb 5 mm, not 50 cm.
 *
 * `sim.blockedHorizontally` keeps its old, looser meaning: `PlayerController` reads it to
 * decide whether a sprint should auto-vault, and that is a question about touching something
 * rather than about being stopped by it.
 */
function tryStepUp(
  sim: PlayerSim,
  cfg: MovementConfig,
  world: CollisionWorld,
  achieved: number,
): boolean {
  const dx = sim.vx * DT;
  const dz = sim.vz * DT;
  const desired = Math.hypot(dx, dz);
  if (!sim.blockedHorizontally || !sim.wasGrounded || cfg.stepHeight <= 0 || desired <= 1e-4) {
    return false;
  }

  const r = cfg.capsuleRadius;
  const h = sim.capsuleHeight;
  const startX = sim.x;
  const startY = sim.y;
  const startZ = sim.z;
  const reach = r + cfg.collisionSkin;

  world.moveCapsule(startX, startY, startZ, 0, cfg.stepHeight, 0, r, h, stepRise);
  const rise = stepRise.y - startY;
  if (rise <= MIN_STEP_RISE) return false;

  // Met near head-on: probe on along the way the body was going.
  if (achieved < desired * STEP_BLOCKED_FRACTION) {
    // Scale the commanded delta up to at least a radius, keeping its direction.
    const probeScale = Math.max(1, reach / desired);
    if (probeStep(cfg, world, startY, rise, h, dx * probeScale, dz * probeScale)) {
      const stepped = Math.hypot(stepDrop.x - startX, stepDrop.z - startZ);
      // The landing has to be further along than simply walking into the thing was.
      if (stepped > achieved + 0.005) return tookStep(sim);
    }
  }

  // Met at an angle, sideways or backing into it: probe straight at each face being pushed.
  for (let i = 0; i < moveOut.contactCount; i++) {
    const i3 = i * 3;
    const ny = moveOut.normals[i3 + 1] ?? 0;
    // Ground the body can walk is not a step, and neither is a ceiling.
    if (ny >= world.groundNormalMin || ny < -0.1) continue;
    const nx = moveOut.normals[i3] ?? 0;
    const nz = moveOut.normals[i3 + 2] ?? 0;
    const flat = Math.hypot(nx, nz);
    if (flat < 1e-3) continue;
    const ix = -nx / flat;
    const iz = -nz / flat;
    const into = dx * ix + dz * iz;
    if (into <= STEP_INTO_SPEED * DT) continue;

    // Onto the tread by a radius, keeping whatever of the move runs along the face.
    const extra = Math.max(0, reach - into);
    if (!probeStep(cfg, world, startY, rise, h, dx + ix * extra, dz + iz * extra)) continue;
    const gained = (stepDrop.x - startX) * ix + (stepDrop.z - startZ) * iz;
    const walked = (moveOut.x - startX) * ix + (moveOut.z - startZ) * iz;
    if (gained > walked + 0.005) return tookStep(sim);
  }
  return false;
}

/**
 * Advance from the risen position by (`dx`, `dz`) and come down, into `stepForward` and
 * `stepDrop`. True when that lands on walkable ground higher than the body started: landing
 * at the same height means there was nothing to climb, the probe found the floor it left,
 * and taking its distance is the speed exploit.
 */
function probeStep(
  cfg: MovementConfig,
  world: CollisionWorld,
  startY: number,
  rise: number,
  height: number,
  dx: number,
  dz: number,
): boolean {
  const r = cfg.capsuleRadius;
  world.moveCapsule(stepRise.x, stepRise.y, stepRise.z, dx, 0, dz, r, height, stepForward);
  world.moveCapsule(stepForward.x, stepForward.y, stepForward.z, 0, -(rise + 0.02), 0, r, height, stepDrop);
  return stepDrop.grounded && stepDrop.y - startY > MIN_STEP_RISE;
}

/**
 * Nothing in here touches the velocity, and that is the point (BACKLOG #9, settled
 * 2026-11-22). The step-up decides *where* the body goes, not how fast: the velocity the
 * blocked move left is the velocity the stepped move carries, and the projection that
 * follows sees `blockedHorizontally` cleared here.
 */
function tookStep(sim: PlayerSim): boolean {
  sim.steppedUp = true;
  sim.blockedHorizontally = false;
  return true;
}

/**
 * The vertical pass: gravity's displacement, the floor it finds and the ceiling it hits.
 *
 * This is the pass that owns `grounded`, because it is the only one whose contacts may be
 * interpreted as floor.
 */
function integrateVertical(sim: PlayerSim, cfg: MovementConfig, world: CollisionWorld): void {
  const r = cfg.capsuleRadius;
  const h = sim.capsuleHeight;
  world.moveCapsule(sim.x, sim.y, sim.z, 0, sim.vy * DT, 0, r, h, moveOut);
  sim.x = moveOut.x;
  sim.y = moveOut.y;
  sim.z = moveOut.z;

  sim.grounded = moveOut.grounded;
  if (moveOut.grounded) {
    sim.groundNx = moveOut.groundNx;
    sim.groundNy = moveOut.groundNy;
    sim.groundNz = moveOut.groundNz;
    sim.groundMaterial = world.colliders.materialAt(moveOut.groundIndex);
  }
  if (moveOut.hitCeiling && sim.vy > 0) sim.vy = 0;
  projectVelocity(sim, moveOut, true);
  if (movementDebug.capture) captureContacts(moveOut);
}

/** The horizontal pass can also land us (walking up a ramp onto flat ground). */
function adoptSteppedGround(sim: PlayerSim, world: CollisionWorld): void {
  if (sim.grounded || !sim.steppedUp) return;
  sim.grounded = true;
  sim.groundNx = stepDrop.groundNx;
  sim.groundNy = stepDrop.groundNy;
  sim.groundNz = stepDrop.groundNz;
  sim.groundMaterial = world.colliders.materialAt(stepDrop.groundIndex);
}

/** Ground snap: stay glued when walking off a step or down a ramp. */
function snapToGround(sim: PlayerSim, cfg: MovementConfig, world: CollisionWorld): void {
  if (
    sim.grounded ||
    !sim.wasGrounded ||
    sim.jumpedThisTick ||
    sim.vy > 0.01 ||
    cfg.groundSnapDist <= 0 ||
    !world.probeGround(sim.x, sim.y, sim.z, cfg.capsuleRadius, sim.capsuleHeight, cfg.groundSnapDist, probe)
  ) {
    return;
  }
  sim.y -= probe.distance;
  sim.grounded = true;
  sim.groundNx = probe.nx;
  sim.groundNy = probe.ny;
  sim.groundNz = probe.nz;
  sim.groundMaterial = world.colliders.materialAt(probe.index);
  if (sim.vy < 0) sim.vy = 0;
}

/**
 * Remove the velocity component driving into each contact.
 * `allowVertical` gates whether the vertical component may be cancelled; the
 * horizontal pass must not zero a jump just because it brushed a wall.
 */
function projectVelocity(sim: PlayerSim, out: MoveOutput, allowVertical: boolean): void {
  for (let i = 0; i < out.contactCount; i++) {
    const i3 = i * 3;
    const nx = out.normals[i3] ?? 0;
    const ny = out.normals[i3 + 1] ?? 0;
    const nz = out.normals[i3 + 2] ?? 0;
    const into = sim.vx * nx + sim.vy * ny + sim.vz * nz;
    if (into >= 0) continue;
    sim.vx -= nx * into;
    sim.vz -= nz * into;
    if (allowVertical) sim.vy -= ny * into;
  }
}

function captureContacts(out: MoveOutput): void {
  for (let i = 0; i < out.contactCount && movementDebug.count < DEBUG_CONTACT_CAP; i++) {
    const src = i * 3;
    const dst = movementDebug.count * 3;
    movementDebug.normals[dst] = out.normals[src] ?? 0;
    movementDebug.normals[dst + 1] = out.normals[src + 1] ?? 0;
    movementDebug.normals[dst + 2] = out.normals[src + 2] ?? 0;
    movementDebug.points[dst] = out.points[src] ?? 0;
    movementDebug.points[dst + 1] = out.points[src + 1] ?? 0;
    movementDebug.points[dst + 2] = out.points[src + 2] ?? 0;
    movementDebug.count++;
  }
}
//#endregion
