import { describe, expect, it } from 'vitest';
import { ProjectilePool } from '../equipment/Projectile';
import { DEFAULT_EQUIPMENT_CONFIG } from '../equipment/EquipmentConfig';
import { equipmentDef } from '../equipment/EquipmentDefs';
import { ColliderSet } from './ColliderSet';
import { CollisionWorld, makeMoveOutput } from './CollisionWorld';
import { makeRayHit } from './Geometry';
import { loadMapCollision } from './MapLoader';
import type { MapDef } from './maps/types';

/**
 * A window stops a walker and nothing else.
 *
 * The studio marks a hitbox whose bullets and sight are not blocked; the importer carries that as
 * `Brush.seeThrough`, and three things must then agree: a round goes through, a line of sight is
 * clear, a grenade flies through — while a player's capsule is still stopped, which is what makes
 * it a window and not an absence.
 */

const BOUNDS = { min: { x: -20, y: -8, z: -20 }, max: { x: 20, y: 12, z: 20 } };
const CFG = DEFAULT_EQUIPMENT_CONFIG;
const FRAG = equipmentDef('frag');

/** A 4 m wide, 3 m tall, 0.3 m thick wall across z = 5, plain or a window. */
function wallWorld(seeThrough: boolean): CollisionWorld {
  const set = new ColliderSet(2);
  set.add({ x: 0, y: 1.5, z: 5 }, { x: 4, y: 3, z: 0.3 }, 0, 0, 0, 'concrete', seeThrough);
  return new CollisionWorld(set, BOUNDS, 4);
}

describe('a see-through box', () => {
  it('stops a ray when it is a wall and lets it pass when it is a window', () => {
    const out = makeRayHit();
    expect(wallWorld(false).raycast(0, 1.5, 0, 0, 0, 1, 20, out)).toBe(true);
    expect(wallWorld(true).raycast(0, 1.5, 0, 0, 0, 1, 20, makeRayHit())).toBe(false);
  });

  it('leaves a line of sight clear through a window and not through a wall', () => {
    expect(wallWorld(false).segmentClear(0, 1.5, 0, 0, 1.5, 10, makeRayHit())).toBe(false);
    expect(wallWorld(true).segmentClear(0, 1.5, 0, 0, 1.5, 10, makeRayHit())).toBe(true);
  });

  it('still stops a walker: the capsule is pushed out of a window as of a wall', () => {
    const w = wallWorld(true);
    const out = makeMoveOutput();
    w.moveCapsule(0, 0, 4.2, 0, 0, 1.5, 0.35, 1.8, out);
    expect(out.z).toBeLessThan(5 - 0.15);
  });

  it('lets a grenade fly through a window and stops it at a wall', () => {
    const run = (seeThrough: boolean): number => {
      const world = wallWorld(seeThrough);
      const pool = new ProjectilePool(2, FRAG);
      const g = pool.spawn(FRAG, 1, 'A', 0, 1.5, 3, 0, 0, 12, FRAG.fuseSeconds);
      if (g === null) throw new Error('no projectile');
      for (let i = 0; i < 30; i++) pool.step(g, world, CFG);
      return g.z;
    };
    expect(run(false)).toBeLessThan(5);
    expect(run(true)).toBeGreaterThan(5.5);
  });

  it('loads from a map: a seeThrough brush is a collider that rays skip', () => {
    const def = {
      brushes: [{ position: { x: 0, y: 1.5, z: 5 }, size: { x: 4, y: 3, z: 0.3 }, rotationY: 0, material: 'concrete', seeThrough: true, hidden: true }],
      props: [],
      spawns: [{ team: 'A', position: { x: 0, y: 0, z: 0 }, facingYaw: 0, radius: 6 }],
      navBounds: BOUNDS,
    } as unknown as MapDef;
    const loaded = loadMapCollision(def);
    expect(loaded.collision.colliders.seeThrough[0]).toBe(1);
    expect(loaded.collision.raycast(0, 1.5, 0, 0, 0, 1, 20, makeRayHit())).toBe(false);
  });
});
