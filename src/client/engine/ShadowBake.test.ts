import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CHECK_FRAMES, ShadowBake } from './ShadowBake';
import { ShadowStage } from './ShadowStage';

/**
 * The state machine that freezes the world's shadow map.
 *
 * Everything worth holding here is a *sequence*, which is why these are scripted frames rather
 * than single calls: a bake is set up on one frame and finished on the next, and getting that
 * order wrong freezes a map drawn with the bodies still in it — a world with a man's shadow
 * printed into the ground for the rest of the match, and nothing in the frame numbers would
 * say so. The refusals matter for the same reason: in `waiting` the game must look exactly
 * like `realtime`, or a classification bug becomes a shadowless map instead of a warning.
 *
 * `gpuWarmup.settled` is true with no renderer attached, so the real singleton is the right
 * one to run against here. The lights are duck-typed: `shadowLightsIn` reads `isLight`,
 * `castShadow` and `shadow`, and a `DirectionalLight` from a test with no renderer would carry
 * a `shadow.map` of null, which is the one state the world-changed check reads as "gone".
 */

interface FakeShadow {
  autoUpdate: boolean;
  needsUpdate: boolean;
  map: object | null;
}

function fakeSun(name = 'sun'): THREE.Object3D & { shadow: FakeShadow } {
  const light = new THREE.Object3D() as THREE.Object3D & {
    isLight: boolean;
    shadow: FakeShadow;
  };
  light.name = name;
  light.isLight = true;
  light.castShadow = true;
  light.shadow = { autoUpdate: true, needsUpdate: false, map: {} };
  return light;
}

function caster(name: string): THREE.Mesh {
  const mesh = new THREE.Mesh();
  mesh.name = name;
  mesh.castShadow = true;
  return mesh;
}

/** A scene with a sun, a registered static group and a registered dynamic one. */
function world(): {
  scene: THREE.Scene;
  stage: ShadowStage;
  sun: THREE.Object3D & { shadow: FakeShadow };
  map: THREE.Group;
  bodies: THREE.Group;
} {
  const scene = new THREE.Scene();
  const stage = new ShadowStage();
  const sun = fakeSun();
  const map = new THREE.Group();
  map.name = 'map';
  const bodies = new THREE.Group();
  bodies.name = 'bodies';
  map.add(caster('wall'), caster('roof'));
  bodies.add(caster('bot'));
  scene.add(sun, map, bodies);
  stage.register(map, 'static');
  stage.register(bodies, 'dynamic');
  return { scene, stage, sun, map, bodies };
}

/** Run `n` serviced frames. */
function frames(bake: ShadowBake, scene: THREE.Object3D, stage: ShadowStage, n: number): void {
  for (let i = 0; i < n; i++) bake.serviceFrame(scene, stage);
}

describe('ShadowBake', () => {
  it('does nothing at all in realtime', () => {
    const { scene, stage, sun, bodies } = world();
    const bake = new ShadowBake();

    frames(bake, scene, stage, CHECK_FRAMES * 2);

    expect(sun.shadow.autoUpdate).toBe(true);
    expect(sun.shadow.needsUpdate).toBe(false);
    expect(bodies.children[0]?.castShadow).toBe(true);
    expect(bake.report()).toMatchObject({ mode: 'realtime', phase: 'off' });
  });

  it('bakes over two frames: the first draws the static world, the second freezes it', () => {
    const { scene, stage, sun, bodies } = world();
    const bake = new ShadowBake();
    bake.setMode('baked');

    bake.serviceFrame(scene, stage);
    // The bake frame: the movers are out of it and the light is asked to draw.
    expect(sun.shadow.needsUpdate).toBe(true);
    expect(sun.shadow.autoUpdate).toBe(true);
    expect(bodies.children[0]?.castShadow).toBe(false);
    expect(bake.report()).toMatchObject({ phase: 'rendering' });

    bake.serviceFrame(scene, stage);

    expect(sun.shadow.autoUpdate).toBe(false);
    expect(bodies.children[0]?.castShadow).toBe(true);
    expect(bake.report()).toMatchObject({ phase: 'held', heldLights: 1, bakedCasters: 2 });
  });

  it('refuses to bake while a caster is unclassified, and leaves the picture alone', () => {
    const { scene, stage, sun } = world();
    scene.add(caster('stray'));
    const bake = new ShadowBake();
    bake.setMode('baked');

    frames(bake, scene, stage, CHECK_FRAMES * 2);

    expect(sun.shadow.autoUpdate).toBe(true);
    expect(bake.report().phase).toBe('waiting');
    expect(bake.report().waitingOn).toContain('unclassified');
  });

  it('bakes once the last unclassified caster is classified', () => {
    const { scene, stage, sun } = world();
    const stray = new THREE.Group();
    stray.name = 'stray';
    stray.add(caster('crate'));
    scene.add(stray);
    const bake = new ShadowBake();
    bake.setMode('baked');
    bake.serviceFrame(scene, stage);
    expect(sun.shadow.autoUpdate).toBe(true);

    stage.register(stray, 'static');
    frames(bake, scene, stage, CHECK_FRAMES + 1);

    expect(sun.shadow.autoUpdate).toBe(false);
    expect(bake.report()).toMatchObject({ phase: 'held', bakedCasters: 3, waitingOn: null });
  });

  it('waits when the scene has no shadow-casting light', () => {
    const { scene, stage, sun } = world();
    sun.castShadow = false;
    const bake = new ShadowBake();
    bake.setMode('baked');

    bake.serviceFrame(scene, stage);

    expect(bake.report()).toMatchObject({ phase: 'waiting', waitingOn: 'a shadow-casting light' });
  });

  it('holds without re-checking until the cadence comes round', () => {
    const { scene, stage, map } = world();
    const bake = new ShadowBake();
    bake.setMode('baked');
    frames(bake, scene, stage, 2);
    expect(bake.report().bakedCasters).toBe(2);

    map.add(caster('shed'));
    frames(bake, scene, stage, CHECK_FRAMES - 1);
    expect(bake.report()).toMatchObject({ phase: 'held', bakedCasters: 2 });

    frames(bake, scene, stage, 3);

    expect(bake.report()).toMatchObject({ phase: 'held', bakedCasters: 3 });
  });

  it('bakes again when the frozen light loses its map', () => {
    const { scene, stage, sun } = world();
    const bake = new ShadowBake();
    bake.setMode('baked');
    frames(bake, scene, stage, 2);
    expect(sun.shadow.autoUpdate).toBe(false);

    // What `Renderer.setShadowQuality` does to a map whose size changed. `needsUpdate` is
    // cleared by hand because the real renderer clears it after a bake and this fake sun
    // does not, so leaving it true would make the assertion below pass on the first bake.
    sun.shadow.map = null;
    sun.shadow.needsUpdate = false;
    // One frame to notice, and the one after it to set the new bake up.
    frames(bake, scene, stage, CHECK_FRAMES + 1);

    expect(sun.shadow.needsUpdate).toBe(true);
    expect(sun.shadow.autoUpdate).toBe(true);
    expect(bake.report().phase).toBe('rendering');
  });

  it('bakes again when the frozen light has left the scene', () => {
    const { scene, stage, sun } = world();
    const bake = new ShadowBake();
    bake.setMode('baked');
    frames(bake, scene, stage, 2);

    scene.remove(sun);
    const replacement = fakeSun('new sun');
    scene.add(replacement);
    frames(bake, scene, stage, CHECK_FRAMES + 2);

    expect(replacement.shadow.autoUpdate).toBe(false);
    expect(bake.report()).toMatchObject({ phase: 'held', heldLights: 1 });
  });

  it('invalidate() re-bakes when held, and does nothing in realtime', () => {
    const { scene, stage, sun } = world();
    const bake = new ShadowBake();
    bake.invalidate();
    expect(bake.report().phase).toBe('off');

    bake.setMode('baked');
    frames(bake, scene, stage, 2);
    bake.invalidate();

    expect(sun.shadow.autoUpdate).toBe(true);
    expect(bake.report().phase).toBe('waiting');
  });

  it('going back to realtime unfreezes every light it held', () => {
    const { scene, stage, sun, bodies } = world();
    const bake = new ShadowBake();
    bake.setMode('baked');
    frames(bake, scene, stage, 2);
    expect(sun.shadow.autoUpdate).toBe(false);

    bake.setMode('realtime');

    expect(sun.shadow.autoUpdate).toBe(true);
    expect(bodies.children[0]?.castShadow).toBe(true);
    expect(bake.report()).toMatchObject({ mode: 'realtime', phase: 'off', heldLights: 0 });
  });

  it('going back to realtime mid-bake puts the hidden casters back', () => {
    const { scene, stage, sun, bodies } = world();
    const bake = new ShadowBake();
    bake.setMode('baked');
    bake.serviceFrame(scene, stage);
    expect(bodies.children[0]?.castShadow).toBe(false);

    bake.setMode('realtime');

    expect(bodies.children[0]?.castShadow).toBe(true);
    expect(sun.shadow.autoUpdate).toBe(true);
  });

  it('setting the mode it is already in does not restart a bake', () => {
    const { scene, stage } = world();
    const bake = new ShadowBake();
    bake.setMode('baked');
    frames(bake, scene, stage, 2);

    bake.setMode('baked');

    expect(bake.report().phase).toBe('held');
  });
});
