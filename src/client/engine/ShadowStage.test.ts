import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ShadowStage } from './ShadowStage';

/**
 * The register that decides which half of the scene the frozen shadow map is allowed to drop.
 *
 * Three things are worth pinning, and they are the three that would be silent if they broke:
 * inheritance down a subtree (a caster built later still gets its root's role), the nearest
 * ancestor winning (a dynamic group under a static one is dynamic, not static), and
 * `unclassified` counting what nobody claimed. The last one is the gate the bake will read, so
 * a bug that returned zero would turn "nothing is missing" into "everything is missing" with
 * no error anywhere.
 *
 * Plain three.js objects; no renderer, no DOM.
 */

function caster(name: string): THREE.Mesh {
  const mesh = new THREE.Mesh();
  mesh.name = name;
  mesh.castShadow = true;
  return mesh;
}

function group(name: string): THREE.Group {
  const g = new THREE.Group();
  g.name = name;
  return g;
}

describe('ShadowStage', () => {
  it('gives every caster under a registered root that root’s role', () => {
    const stage = new ShadowStage();
    const scene = new THREE.Scene();
    const map = group('map');
    const deep = group('deep');
    map.add(deep);
    deep.add(caster('wall'), caster('roof'));
    scene.add(map);
    stage.register(map, 'static');

    expect(stage.audit(scene)).toMatchObject({ static: 2, dynamic: 0, unclassified: 0 });
  });

  it('counts a caster added after registration', () => {
    const stage = new ShadowStage();
    const scene = new THREE.Scene();
    const bodies = group('bodies');
    scene.add(bodies);
    stage.register(bodies, 'dynamic');
    expect(stage.audit(scene).dynamic).toBe(0);

    bodies.add(caster('bot'));

    expect(stage.audit(scene).dynamic).toBe(1);
  });

  it('lets the nearest registered ancestor win', () => {
    const stage = new ShadowStage();
    const scene = new THREE.Scene();
    const map = group('map');
    const sentry = group('sentry');
    map.add(sentry);
    sentry.add(caster('turret'));
    map.add(caster('wall'));
    scene.add(map);
    stage.register(map, 'static');
    stage.register(sentry, 'dynamic');

    expect(stage.audit(scene)).toMatchObject({ static: 1, dynamic: 1, unclassified: 0 });
  });

  it('reports a caster no root claims, with its path', () => {
    const stage = new ShadowStage();
    const scene = new THREE.Scene();
    scene.name = 'scene';
    const stray = group('stray');
    stray.add(caster('crate'));
    scene.add(stray);

    const audit = stage.audit(scene);

    expect(audit.unclassified).toBe(1);
    expect(audit.samples[0]?.path).toBe('scene / stray / crate');
  });

  it('ignores a mesh that casts no shadow', () => {
    const stage = new ShadowStage();
    const scene = new THREE.Scene();
    const map = group('map');
    const quiet = new THREE.Mesh();
    quiet.name = 'glass';
    map.add(quiet, caster('wall'));
    scene.add(map);
    stage.register(map, 'static');

    expect(stage.audit(scene)).toMatchObject({ static: 1, unclassified: 0 });
  });

  it('forgets a root, which makes its casters unclassified again', () => {
    const stage = new ShadowStage();
    const scene = new THREE.Scene();
    const map = group('map');
    map.add(caster('wall'));
    scene.add(map);
    stage.register(map, 'static');
    expect(stage.audit(scene).static).toBe(1);

    stage.forget(map);

    expect(stage.audit(scene)).toMatchObject({ static: 0, unclassified: 1 });
  });

  it('caps the sample list without capping the count', () => {
    const stage = new ShadowStage();
    const scene = new THREE.Scene();
    for (let i = 0; i < 25; i++) scene.add(caster(`stray-${i}`));

    const audit = stage.audit(scene);

    expect(audit.unclassified).toBe(25);
    expect(audit.samples).toHaveLength(20);
  });

  it('re-registering a root replaces its role', () => {
    const stage = new ShadowStage();
    const scene = new THREE.Scene();
    const g = group('g');
    g.add(caster('thing'));
    scene.add(g);

    stage.register(g, 'static');
    stage.register(g, 'dynamic');

    expect(stage.size).toBe(1);
    expect(stage.audit(scene)).toMatchObject({ static: 0, dynamic: 1 });
  });

  it('clear() drops every root', () => {
    const stage = new ShadowStage();
    const a = group('a');
    const b = group('b');
    stage.register(a, 'static');
    stage.register(b, 'dynamic');

    stage.clear();

    expect(stage.size).toBe(0);
    expect(stage.roleOf(a)).toBeNull();
  });
});
