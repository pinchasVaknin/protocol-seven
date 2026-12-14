import { simCos, simSin } from '../../core/SimMath';
import { describe, expect, it } from 'vitest';
import { importBuilderMap, toGameRotation, BUILDER_SCHEMA } from './MapBuilderImport';
import { writeBasis } from '../ColliderSet';
import { loadMapCollision } from '../MapLoader';

const ENVIRONMENT = {
  fog: { color: '#c9ae83', near: 72, far: 210 },
  hemisphere: { skyColor: '#d6e2f2', groundColor: '#b08c58', intensity: 1.5 },
  sky: { zenith: '#5f8fc4', falloff: 0.62, disc: { color: '#fff6e0', sizeDeg: 2.2, glowDeg: 26, intensity: 1.5 } },
  sun: { color: '#fff1d4', intensity: 3.1, direction: { x: 0.2, y: -0.94, z: 0.27 } },
};

function object(type: string, position: number[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: `o_${type}`, name: type, type, position, rotationDeg: [0, 90, 0], scale: [1, 1, 1], hitboxIds: [], ...extra };
}

function fixture(): Record<string, unknown> {
  return {
    schema: BUILDER_SCHEMA,
    mapId: 'map_1',
    mapName: 'Test',
    navBounds: { min: { x: -30, y: -4, z: -30 }, max: { x: 30, y: 12, z: 30 } },
    environment: ENVIRONMENT,
    brushes: [
      { name: 'floor', position: { x: 0, y: -0.5, z: 0 }, size: { x: 58, y: 1, z: 58 }, rotationY: 0, material: 'concrete' },
      { name: 'ramp', position: { x: 5, y: 1, z: 5 }, size: { x: 4, y: 0.3, z: 6 }, rotationY: 0.5, rotationX: 0.3, material: 'u_grass', solid: false },
    ],
    objects: [
      object('spawn_alpha', [-20, 0, 0]),
      object('spawn_bravo', [20, 0, 0]),
      object('flag', [0, 0, -10], { radius: 4, label: 'A' }),
      object('flag', [0, 0, 10], { radius: 4, label: 'B' }),
      object('bomb_zone', [-10, 0, 10], { radius: 5, label: 'A' }),
      object('bomb_zone', [10, 0, -10], { radius: 5, label: 'B' }),
      object('supply_point', [-5, 0, 5], { radius: 2.5, label: '' }),
      object('custom_model', [3, 0, 3], { modelUrl: '/models/props/plants/Tree.glb', scale: [2, 2, 2] }),
      object('custom_model', [4, 0, 3], { modelUrl: '/models/x.glb', bakedUrl: '/models/baked/x.glb' }),
      object('container_blue', [0, 0, 0]),
    ],
    hitboxes: [
      { id: 'h1', tag: 'wall', solid: true, material: 'concrete', boxes: [{ material: 'concrete', center: [1, 1, 1], size: [2, 2, 2], rotationDeg: [0, 90, 0] }] },
      { id: 'h2', tag: 'wall', solid: true, material: 'concrete', boxes: [{ material: 'concrete', center: [1, 1, 1], size: [2, 2, 2], rotationDeg: [0, 90, 0] }] },
      { id: 'h3', tag: 'ramp', solid: true, material: 'concrete', boxes: [{ material: 'concrete', center: [8, 1, 1], size: [2, 0.3, 4], rotationDeg: [20, 0, 0] }] },
      { id: 'h4', tag: 'trigger', solid: false, material: 'concrete', boxes: [{ material: 'concrete', center: [0, 1, 0], size: [1, 1, 1], rotationDeg: [0, 0, 0] }] },
    ],
  };
}

const OPTIONS = { id: 'mp_test', materialMap: { u_grass: 'sand' } as const };

describe('importBuilderMap', () => {
  it('imports a complete map and reports what it did', () => {
    const r = importBuilderMap(fixture(), OPTIONS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.def.id).toBe('mp_test');
    expect(r.def.name).toBe('Test');
    expect(r.report.stats).toMatchObject({ spawnsA: 1, spawnsB: 1, flags: 2, bombsites: 2, supplyPoints: 1, models: 2, distinctModels: 2 });
  });

  it('maps the studio materials by default', () => {
    const map = fixture();
    (map['brushes'] as Record<string, unknown>[]).push({ position: { x: 0, y: 0, z: 0 }, size: { x: 1, y: 1, z: 1 }, rotationY: 0, material: 'u_qurk6l' });
    const r = importBuilderMap(map, { id: 'mp_test', materialMap: { u_grass: 'sand' } });
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.brushes.some((b) => b.material === 'grass')).toBe(true);
  });

  it('maps the studio material and keeps a non-solid brush non-solid', () => {
    const r = importBuilderMap(fixture(), OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    const ramp = r.def.brushes.find((b) => b.rotationX !== undefined && b.hidden !== true);
    expect(ramp).toMatchObject({ material: 'sand', solid: false });
  });

  it('turns each hitbox box into a hidden, colliding brush in radians and merges repeats', () => {
    const r = importBuilderMap(fixture(), OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    const hidden = r.def.brushes.filter((b) => b.hidden === true);
    expect(hidden).toHaveLength(2); // h1 + h3; h2 repeats h1, h4 is a trigger
    expect(hidden[0]?.rotationY).toBeCloseTo(Math.PI / 2, 6);
    expect(hidden[1]?.rotationX).toBeCloseTo((20 * Math.PI) / 180, 6);
    expect(r.report.warnings.join(' ')).toMatch(/identical hitbox boxes were merged/);
    expect(r.report.warnings.join(' ')).toMatch(/trigger hitboxes/);
  });

  it('keeps a brush layer (the studio draw priority), clamped to 1-8', () => {
    const raw = fixture();
    (raw['brushes'] as Record<string, unknown>[]).push(
      { name: 'path', position: { x: 0, y: 0, z: 0 }, size: { x: 2, y: 0.3, z: 2 }, rotationY: 0, material: 'concrete', layer: 3 },
      { name: 'over', position: { x: 0, y: 0, z: 0 }, size: { x: 2, y: 0.3, z: 2 }, rotationY: 0, material: 'concrete', layer: 99 },
    );
    const r = importBuilderMap(raw, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.brushes.slice(0, 4).map((b) => b.layer)).toEqual([undefined, undefined, 3, 8]);
  });

  it('marks a hitbox that lets bullets and sight through as see-through, and only that', () => {
    const raw = fixture();
    (raw['hitboxes'] as Record<string, unknown>[]).push({
      id: 'win', tag: 'wall', solid: true, bulletBlock: false, sightBlock: false, material: 'concrete',
      boxes: [{ material: 'concrete', center: [9, 2, 9], size: [2, 1, 0.1], rotationDeg: [0, 0, 0] }],
    }, {
      id: 'half', tag: 'wall', solid: true, bulletBlock: false, sightBlock: true, material: 'concrete',
      boxes: [{ material: 'concrete', center: [-9, 2, 9], size: [2, 1, 0.1], rotationDeg: [0, 0, 0] }],
    });
    const r = importBuilderMap(raw, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    const hidden = r.def.brushes.filter((b) => b.hidden === true);
    expect(hidden.filter((b) => b.seeThrough === true)).toHaveLength(1);
    expect(hidden.find((b) => b.seeThrough === true)?.position.x).toBe(9);
  });

  it('turns an invisible wall into a box that is not drawn and stops a walker only', () => {
    const raw = fixture();
    (raw['brushes'] as Record<string, unknown>[]).push({
      name: 'edge', position: { x: 7, y: 2, z: -7 }, size: { x: 4, y: 4, z: 0.3 }, rotationY: 0, material: 'concrete', playerOnly: true,
    });
    const r = importBuilderMap(raw, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    const wall = r.def.brushes.find((b) => b.position.x === 7 && b.position.z === -7);
    expect(wall).toMatchObject({ hidden: true, seeThrough: true, shadows: false });
    expect(wall?.solid).toBeUndefined();
    expect(r.def.brushes.filter((b) => b.seeThrough === true)).toHaveLength(1);
  });

  it("takes the Latin display name over the name the author typed", () => {
    const raw = fixture();
    raw['mapName'] = 'מפה 1';
    const hebrew = importBuilderMap(raw, OPTIONS);
    if (!hebrew.ok) throw new Error(hebrew.errors.join('\n'));
    expect(hebrew.def.name).toBe('מפה 1');
    raw['displayName'] = 'MAP 1';
    const latin = importBuilderMap(raw, OPTIONS);
    if (!latin.ok) throw new Error(latin.errors.join('\n'));
    expect(latin.def.name).toBe('MAP 1');
  });

  it('asks the navmesh bake for climb links, which a hand-built map has to opt into', () => {
    const r = importBuilderMap(fixture(), OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.navClimb).toBe(true);
    // And it asks for the cells to be measured as a body: a map drawn as architecture has
    // staircases a metre wide, and the centre test bakes those as nothing at all.
    expect(r.def.navBody).toBe(true);
    // The layer cap is left to the default on purpose: it is not what limits an imported map.
    expect(r.def.navLayers).toBeUndefined();
  });

  it('derives cover from the boxes the author tagged cover, and still walls them', () => {
    const raw = fixture();
    (raw['hitboxes'] as Record<string, unknown>[]).push({
      id: 'cov', tag: 'cover', solid: true, material: 'concrete',
      boxes: [{ material: 'concrete', center: [14, 0.5, 0], size: [1.2, 1, 1.2], rotationDeg: [0, 0, 0] }],
    });
    const r = importBuilderMap(raw, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    // Four faces a body fits behind, each standing clear of the box.
    expect(r.def.coverPoints).toHaveLength(4);
    expect(r.report.stats.coverPoints).toBe(4);
    for (const p of r.def.coverPoints) {
      expect(Math.hypot(p.position.x - 14, p.position.z)).toBeGreaterThan(0.6);
    }
    // Cover is a wall as well as a place to stand: the box is still collided with.
    const base = importBuilderMap(fixture(), OPTIONS);
    if (!base.ok) throw new Error(base.errors.join('\n'));
    expect(loadMapCollision(r.def).stats.colliders).toBe(loadMapCollision(base.def).stats.colliders + 1);
  });

  it('reads a ladder under either tag name, and makes a collider of neither', () => {
    const raw = fixture();
    (raw['hitboxes'] as Record<string, unknown>[]).push({
      id: 'lad', tag: 'ladder', solid: true, material: 'concrete',
      boxes: [{ material: 'concrete', center: [12, 2, 0], size: [0.9, 3.2, 0.3], rotationDeg: [10, 0, 0] }],
    }, {
      // `climb` is what the studio exported before the rename. An older file keeps its ladders.
      id: 'old', tag: 'climb', solid: true, material: 'concrete',
      boxes: [{ material: 'concrete', center: [-12, 2, 0], size: [0.9, 3.2, 0.3], rotationDeg: [0, 0, 10] }],
    });
    const r = importBuilderMap(raw, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.climbZones?.map((z) => z.position.x).sort((a, b) => a - b)).toEqual([-12, 12]);
    // Neither tag is a wall: a ladder is walked into, not bumped into, so the collider count
    // is the one the same map has without them.
    const base = importBuilderMap(fixture(), OPTIONS);
    if (!base.ok) throw new Error(base.errors.join('\n'));
    const loaded = loadMapCollision(r.def);
    expect(loaded.collision.colliders.climbCount).toBe(2);
    expect(loaded.stats.colliders).toBe(loadMapCollision(base.def).stats.colliders);
  });

  it('reads the game points straight from the file', () => {
    const r = importBuilderMap(fixture(), OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.spawns.map((s) => s.team)).toEqual(['A', 'B']);
    expect(r.def.objectives.map((o) => `${o.kind}:${o.label}:${o.radius}`)).toEqual([
      'flag:A:4',
      'flag:B:4',
      'bombsite:A:5',
      'bombsite:B:5',
    ]);
    expect(r.def.supply).toEqual([{ id: 'supply_1', position: { x: -5, y: 0, z: 5 }, rotationY: Math.PI / 2, radius: 2.5 }]);
    expect(r.def.props.map((p) => p.shape)).toEqual(['ammoCrate']);
  });

  /**
   * Search & Destroy's attackers play from the Bravo end in every round, so that end's bomb
   * spawn is the only one the game has a use for. Without one the mode works a point out from
   * spawn zones, which after the side swap is the defenders' end.
   */
  it('reads the bomb spawn of the attacking end, and of no other', () => {
    const map = fixture();
    (map['objects'] as Record<string, unknown>[]).push(
      object('bomb_spawn', [-18, 0, 0], { team: 'A' }),
      object('bomb_spawn', [18, 5, 2], { team: 'B' }),
    );
    const r = importBuilderMap(map, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.objectives.filter((o) => o.kind === 'bombspawn')).toEqual([
      { id: 'snd_bomb', kind: 'bombspawn', label: 'X', position: { x: 18, y: 5, z: 2 }, radius: 1 },
    ]);
    expect(r.report.warnings.join(' ')).not.toContain('bomb');
  });

  it('says so when a map places bomb spawns and none is for the attacking end', () => {
    const map = fixture();
    (map['objects'] as Record<string, unknown>[]).push(object('bomb_spawn', [-18, 0, 0], { team: 'A' }));
    const r = importBuilderMap(map, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.objectives.some((o) => o.kind === 'bombspawn')).toBe(false);
    expect(r.report.warnings.join(' ')).toContain('no Bravo bomb spawn');
  });

  it('puts the capture circle on the ground and lifts only the flag', () => {
    const map = fixture();
    (map['objects'] as Record<string, unknown>[]).push(object('flag', [0, 4.5, 0], { radius: 7.5, label: 'C', groundY: 0.2 }));
    const r = importBuilderMap(map, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    const c = r.def.objectives.find((o) => o.label === 'C');
    expect(c?.position.y).toBe(0.2);
    expect(c?.markerHeight).toBeCloseTo(4.3, 6);
    expect(r.def.objectives.find((o) => o.label === 'A')?.markerHeight).toBeUndefined();
  });

  it('prefers the baked model and warns about placeholders', () => {
    const r = importBuilderMap(fixture(), OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.models?.map((m) => m.url)).toEqual(['/models/studio/props/plants/Tree.glb', '/models/studio/baked/x.glb']);
    expect(r.report.warnings.join(' ')).toMatch(/1 objects of type "container_blue"/);
  });

  it('builds the lights and ambient from the environment, nothing invented', () => {
    const r = importBuilderMap(fixture(), OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.ambient).toMatchObject({ fogColor: 0xc9ae83, fogNear: 72, fogFar: 210, skyColor: 0xd6e2f2 });
    expect(r.def.ambient.sky.zenith).toBe(0x5f8fc4);
    const sun = r.def.lights.find((l) => l.kind === 'directional');
    expect(sun).toMatchObject({ intensity: 3.1, castShadow: true, shadowExtent: 43 });
  });

  it('loads as collision through the ordinary map loader', () => {
    const r = importBuilderMap(fixture(), OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    const loaded = loadMapCollision(r.def);
    expect(loaded.stats.colliders).toBeGreaterThan(2);
  });

  it('keeps the facing the author gave each spawn, and does not turn it to the middle', () => {
    // Two spawns, two rotations, and neither is the one the old rule produced: the middle of
    // this fixture is (0, 0), so facing it from (-20, 0, 0) reads -90 deg and from (20, 0, 0)
    // reads +90 deg. 90 and 215 therefore fail if anything turns a spawn towards the middle,
    // and 215 fails again if the two are read from one shared value.
    const f = fixture();
    const objects = f['objects'] as Record<string, unknown>[];
    f['objects'] = objects.map((o) =>
      o['type'] === 'spawn_bravo' ? { ...o, rotationDeg: [0, 215, 0] } : o,
    );
    const r = importBuilderMap(f, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));

    const [alpha, bravo] = r.def.spawns;
    expect(alpha?.facingYaw).toBeCloseTo((90 * Math.PI) / 180, 6);
    expect(bravo?.facingYaw).toBeCloseTo((215 * Math.PI) / 180, 6);

    // And the middle is where neither of them looks: alpha sits due west of it and faces north.
    const mid = {
      x: (r.def.navBounds.min.x + r.def.navBounds.max.x) / 2,
      z: (r.def.navBounds.min.z + r.def.navBounds.max.z) / 2,
    };
    const toMidX = mid.x - (alpha?.position.x ?? 0);
    expect(-simSin(alpha?.facingYaw ?? 0)).not.toBeCloseTo(toMidX / Math.abs(toMidX), 2);
  });

  it('imports a Free-for-All spawn as one, with its own radius and facing', () => {
    const f = fixture();
    const objects = f['objects'] as Record<string, unknown>[];
    f['objects'] = [
      ...objects,
      object('spawn_ffa', [7, 0, -7], { radius: 4, rotationDeg: [0, 215, 0] }),
    ];
    const r = importBuilderMap(f, OPTIONS);
    if (!r.ok) throw new Error(r.errors.join('\n'));
    expect(r.def.spawns.map((s) => s.team)).toEqual(['A', 'B', 'FFA']);
    const ffa = r.def.spawns[2];
    expect(ffa?.position).toEqual({ x: 7, y: 0, z: -7 });
    expect(ffa?.radius).toBe(4);
    expect(ffa?.facingYaw).toBeCloseTo((215 * Math.PI) / 180, 6);
  });

  it('lists every problem at once instead of the first', () => {
    const bad = fixture();
    delete bad['environment'];
    bad['objects'] = [object('spawn_alpha', [0, 0, 0])];
    const r = importBuilderMap(bad, { id: 'mp_test' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const all = r.errors.join('\n');
    expect(all).toMatch(/material "u_grass" has no game material/);
    expect(all).toMatch(/no Spawn Bravo/);
    expect(all).toMatch(/no environment block/);
  });

  it('rejects the wrong schema and a bad id without throwing', () => {
    expect(importBuilderMap({ schema: 'nope' }, OPTIONS).ok).toBe(false);
    expect(importBuilderMap(fixture(), { id: 'Bad Id' }).ok).toBe(false);
    expect(importBuilderMap(null, OPTIONS).ok).toBe(false);
  });
});

describe('toGameRotation', () => {
  /** The studio's matrix, R = Rz * Rx * Ry, column-major axes: what the author sees. */
  function studioAxes(rx: number, ry: number, rz: number): number[] {
    const cx = simCos(rx), sx = simSin(rx), cy = simCos(ry), sy = simSin(ry), cz = simCos(rz), sz = simSin(rz);
    const m = [
      [cz * cy - sz * sx * sy, -sz * cx, cz * sy + sz * sx * cy],
      [sz * cy + cz * sx * sy, cz * cx, sz * sy - cz * sx * cy],
      [-cx * sy, sx, cx * cy],
    ];
    return [m[0]![0]!, m[1]![0]!, m[2]![0]!, m[0]![1]!, m[1]![1]!, m[2]![1]!, m[0]![2]!, m[1]![2]!, m[2]![2]!];
  }

  it('gives the game collider the same pose the studio shows, for tilted and turned boxes', () => {
    const deg = Math.PI / 180;
    // A stair slab turned and rolled and pitched, a cottage ramp, a pitched box turned half round.
    for (const [x, y, z] of [[-24, -39, 26], [33, -143, -22], [8, -77, 31], [-32, 180, 0], [90, 20, 10], [0, 0, 35]]) {
      const g = toGameRotation(x! * deg, y! * deg, z! * deg);
      const basis = new Float32Array(9);
      writeBasis(g.y, g.x, g.z, basis);
      const want = studioAxes(x! * deg, y! * deg, z! * deg);
      for (let i = 0; i < 9; i++) expect(basis[i]).toBeCloseTo(want[i]!, 5);
    }
  });

  it('leaves a rotation about one axis exactly as it was', () => {
    expect(toGameRotation(0, 1.2, 0)).toEqual({ x: 0, y: 1.2, z: 0 });
  });
});
