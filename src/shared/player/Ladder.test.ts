import { describe, expect, it } from 'vitest';
import { createGameBus } from '../core/Events';
import { Btn, type MutableInputCommand } from '../core/InputCommand';
import { ColliderSet } from '../world/ColliderSet';
import { CollisionWorld } from '../world/CollisionWorld';
import { DEFAULT_MOVEMENT_CONFIG } from './MovementConfig';
import { PlayerController } from './PlayerController';

/**
 * A ladder: a volume a player climbs rather than collides with.
 *
 * The world is a floor, a platform 4 m up, and a one-metre-wide ladder standing against the
 * platform's edge. The player stands in front of it facing it, as the studio's ladders are used.
 */

const CFG = DEFAULT_MOVEMENT_CONFIG;

function rig(withLadder = true) {
  const set = new ColliderSet(4, 1);
  set.add({ x: 0, y: -1, z: 0 }, { x: 100, y: 2, z: 100 }, 0, 0, 0, 'concrete');
  // A platform whose top is y = 4 and whose near edge is z = -1.
  set.add({ x: 0, y: 3.5, z: -4 }, { x: 8, y: 1, z: 6 }, 0, 0, 0, 'concrete');
  if (withLadder) set.addClimbZone({ x: 0, y: 2.2, z: -0.8 }, { x: 1, y: 4.4, z: 0.3 }, 0, 0, 0);
  const world = new CollisionWorld(set, { min: { x: -50, y: -8, z: -50 }, max: { x: 50, y: 24, z: 50 } }, 8);
  world.configure(CFG.maxSlopeDeg, CFG.collisionSkin);
  const player = new PlayerController({ ...CFG }, world, createGameBus());
  const cmd: MutableInputCommand = { seq: 0, tickIndex: 0, moveX: 0, moveZ: 0, yaw: 0, pitch: 0, buttons: 0, sampledAtMs: 0 };
  let tick = 0;
  const step = (moveZ: number, buttons = 0, yaw = 0, moveX = 0): void => {
    cmd.seq = tick;
    cmd.tickIndex = tick;
    cmd.moveZ = moveZ;
    cmd.moveX = moveX;
    cmd.yaw = yaw;
    cmd.buttons = buttons;
    cmd.sampledAtMs = tick * (1000 / 60);
    player.step(cmd);
    tick++;
  };
  const run = (n: number, moveZ: number, buttons = 0, yaw = 0): void => {
    for (let i = 0; i < n; i++) step(moveZ, buttons, yaw);
  };
  return { player, step, run };
}

describe('a ladder', () => {
  it('climbs when forward is held facing it, and reaches the platform', () => {
    const { player, step, run } = rig();
    player.spawn(0, 0, 1.2, 0); // yaw 0 looks toward -z, into the ladder
    run(10, 0);
    run(185, 1);
    expect(player.sim.y).toBeGreaterThan(3.9);
    expect(player.sim.z).toBeLessThan(-0.9); // carried over the lip onto the platform
    step(0);
    expect(player.sim.grounded).toBe(true);
  });

  it('goes up at the configured speed', () => {
    const { player, run } = rig();
    player.spawn(0, 0, 1.2, 0);
    run(30, 1);
    const y0 = player.sim.y;
    run(30, 1); // half a second
    expect(player.sim.y - y0).toBeCloseTo(CFG.climbSpeed * 0.5, 1);
  });

  it('holds still on the ladder with no input, instead of falling', () => {
    const { player, run } = rig();
    player.spawn(0, 0, 1.2, 0);
    run(100, 1);
    const y = player.sim.y;
    run(60, 0);
    expect(player.sim.y).toBeCloseTo(y, 2);
    expect(player.sim.onLadder).toBe(true);
  });

  it('comes down on back and lets go at the floor', () => {
    const { player, run } = rig();
    player.spawn(0, 0, 1.2, 0);
    run(100, 1);
    expect(player.sim.y).toBeGreaterThan(1.5);
    run(200, -1);
    expect(player.sim.y).toBeLessThan(0.05);
    expect(player.sim.onLadder).toBe(false);
  });

  it('is let go of with a jump, and the player falls', () => {
    const { player, step, run } = rig();
    player.spawn(0, 0, 1.2, 0);
    run(60, 1);
    expect(player.sim.onLadder).toBe(true);
    step(0, Btn.Jump);
    run(5, 0);
    expect(player.sim.onLadder).toBe(false);
    run(120, 0);
    expect(player.sim.y).toBeLessThan(0.05);
  });

  it('does not grab a player who is facing away or merely walking past', () => {
    const { player, run } = rig();
    player.spawn(0, 0, 1.2, 0);
    run(10, 0);
    run(60, 1, 0, Math.PI); // forward is +z, away from the ladder
    expect(player.sim.onLadder).toBe(false);
    expect(player.sim.y).toBeLessThan(0.05);

    // Walking along the ladder's face sideways, never pressing forward.
    const side = rig();
    side.player.spawn(-3, 0, -0.5, 0);
    for (let i = 0; i < 120; i++) side.step(0, 0, 0, 1);
    expect(side.player.sim.onLadder).toBe(false);
    expect(side.player.sim.x).toBeGreaterThan(-2);
  });

  it('does nothing in a world without ladders', () => {
    const { player, run } = rig(false);
    player.spawn(0, 0, 1.2, 0);
    run(120, 1);
    expect(player.sim.onLadder).toBe(false);
    expect(player.sim.y).toBeLessThan(0.05);
  });
});
