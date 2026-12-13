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
 *
 * **Hold is taken by pressing jump, and by nothing else** (the human, 2026-12-13). Walking into
 * a ladder used to be enough, and a ladder standing in a route then took the player off the
 * floor as they crossed it. So every test here presses once before it climbs, and the press that
 * takes hold is spent: the next press is the one that lets go.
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
  /** One press of jump, which is the only thing that takes hold of a ladder. */
  const grab = (yaw = 0): void => {
    step(0, Btn.Jump, yaw);
  };
  return { player, step, run, grab };
}

describe('a ladder', () => {
  it('climbs once hold is taken facing it, and reaches the platform', () => {
    const { player, step, run, grab } = rig();
    player.spawn(0, 0, -0.5, 0); // yaw 0 looks toward -z, into the ladder
    run(10, 0);
    grab();
    run(185, 1);
    expect(player.sim.y).toBeGreaterThan(3.9);
    expect(player.sim.z).toBeLessThan(-0.9); // carried over the lip onto the platform
    step(0);
    expect(player.sim.grounded).toBe(true);
  });

  it('goes up at the configured speed', () => {
    const { player, run, grab } = rig();
    player.spawn(0, 0, -0.5, 0);
    grab();
    run(30, 1);
    const y0 = player.sim.y;
    run(30, 1); // half a second
    expect(player.sim.y - y0).toBeCloseTo(CFG.climbSpeed * 0.5, 1);
  });

  it('holds still on the ladder with no input, instead of falling', () => {
    const { player, run, grab } = rig();
    player.spawn(0, 0, -0.5, 0);
    grab();
    run(100, 1);
    const y = player.sim.y;
    run(60, 0);
    expect(player.sim.y).toBeCloseTo(y, 2);
    expect(player.sim.onLadder).toBe(true);
  });

  it('comes down on back and lets go at the floor', () => {
    const { player, run, grab } = rig();
    player.spawn(0, 0, -0.5, 0);
    grab();
    run(100, 1);
    expect(player.sim.y).toBeGreaterThan(1.5);
    run(200, -1);
    expect(player.sim.y).toBeLessThan(0.05);
    expect(player.sim.onLadder).toBe(false);
  });

  it('is let go of with a second press of jump, and the player falls', () => {
    const { player, step, run, grab } = rig();
    player.spawn(0, 0, -0.5, 0);
    grab();
    run(60, 1);
    expect(player.sim.onLadder).toBe(true);
    step(0, Btn.Jump);
    run(5, 0);
    expect(player.sim.onLadder).toBe(false);
    run(120, 0);
    expect(player.sim.y).toBeLessThan(0.05);
  });

  it('does not grab a player who is out of reach or looking along it', () => {
    // Not "facing away": `facingLadder` takes the absolute of the dot, so the face is climbed
    // from either side on purpose, and a yaw of 180 degrees is the far side of the same rungs.
    // What is refused is a press with no ladder within `capsuleRadius + LADDER_REACH`, and a
    // look along the face rather than into it.
    const { player, run, grab } = rig();
    player.spawn(0, 0, 2.5, 0); // two metres clear of the volume, looking straight at it
    grab();
    run(30, 0);
    expect(player.sim.onLadder).toBe(false);

    // Standing at it, but looking along its face: the press is spent on an ordinary jump. The
    // alternation matters because a held button is one press, so this really is thirty of them.
    const along = rig();
    along.player.spawn(0, 0, -0.5, 0);
    for (let i = 0; i < 60; i++) along.step(0, i % 2 === 0 ? Btn.Jump : 0, Math.PI / 2);
    expect(along.player.sim.onLadder).toBe(false);

    // Walking along the ladder's face sideways, never pressing at all.
    const side = rig();
    side.player.spawn(-3, 0, -0.5, 0);
    for (let i = 0; i < 120; i++) side.step(0, 0, 0, 1);
    expect(side.player.sim.onLadder).toBe(false);
    expect(side.player.sim.x).toBeGreaterThan(-2);
  });

  it('squares the body onto the ladder as it takes hold', () => {
    // The rig's ladder is one metre wide and centred on x = 0. A press from half a metre to
    // the side used to climb a column of air beside the rungs and drop the player at the top.
    // Sideways only: how far out they stand is left alone, because the climb is built on it.
    const { player, grab } = rig();
    player.spawn(0.5, 0, -0.35, 0);
    grab();
    expect(player.sim.onLadder).toBe(true);
    expect(player.sim.x).toBeCloseTo(0, 5);
    expect(player.sim.z).toBeCloseTo(-0.35, 5);

    // Reached from the other face, and the standoff they chose is still theirs.
    const far = rig();
    far.player.spawn(-0.4, 0, -1.4, Math.PI);
    far.step(0, Btn.Jump, Math.PI);
    expect(far.player.sim.onLadder).toBe(true);
    expect(far.player.sim.x).toBeCloseTo(0, 5);
    expect(far.player.sim.z).toBeCloseTo(-1.4, 5);
  });

  it('climbs straight up from where it squared on, however crooked the approach', () => {
    const { player, step, run, grab } = rig();
    player.spawn(0.5, 0, -0.35, 0);
    grab();
    run(185, 1);
    // The same top the straight-on climb reaches, not a column of air half a metre to the side.
    expect(player.sim.y).toBeGreaterThan(3.9);
    expect(player.sim.x).toBeCloseTo(0, 2);
    step(0);
    expect(player.sim.grounded).toBe(true);
  });

  it('does not take hold of a ladder a player only walks into', () => {
    // The change of 2026-12-13, pinned: forward alone, facing it, touching it, as long as you
    // like. This is the route-crossing case -- a ladder in a doorway used to lift the player.
    const { player, run } = rig();
    player.spawn(0, 0, -0.5, 0);
    run(200, 1);
    expect(player.sim.onLadder).toBe(false);
    expect(player.sim.y).toBeLessThan(0.05);
  });

  it('does nothing in a world without ladders', () => {
    const { player, run, grab } = rig(false);
    player.spawn(0, 0, -0.5, 0);
    grab();
    run(120, 1);
    expect(player.sim.onLadder).toBe(false);
    expect(player.sim.y).toBeLessThan(0.05);
  });
});
