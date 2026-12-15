import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapDef, ModelDef } from '../../shared/world/maps/types';
import { LoadGate } from './LoadGate';
import { IDLE_MS } from './ModelCache';
import { MapModels, buildInstances, groupByUrl, newModelCache, normaliseScene, placementMatrix, templateOf } from './MapModels';

/** The one file read is stubbed, so these tests are about the bookkeeping and not the network. */
const loadAsyncStub = vi.fn();
vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    async loadAsync(url: string): Promise<unknown> {
      return loadAsyncStub(url);
    }
  },
}));

/**
 * The studio's arithmetic, held here so a model placed in the game lands where it was placed in
 * the editor. The studio's own functions are the reference: `normalizeLoadedModel` and the
 * wrapper's position, ZXY rotation and scale.
 */

function placement(over: Partial<ModelDef> = {}): ModelDef {
  return {
    url: '/models/studio/a.glb',
    position: { x: 0, y: 0, z: 0 },
    rotationDeg: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
    ...over,
  };
}

function boxScene(w: number, h: number, d: number, at: [number, number, number] = [0, 0, 0]): THREE.Group {
  const scene = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color: 0x336699 }));
  mesh.position.set(...at);
  scene.add(mesh);
  return scene;
}

describe('normaliseScene', () => {
  it('stands the model on y = 0, centred on its footprint, leaving a normal size alone', () => {
    const scene = boxScene(2, 3, 4, [10, 7, -5]);
    normaliseScene(scene);
    const box = new THREE.Box3().setFromObject(scene);
    expect(box.min.y).toBeCloseTo(0, 6);
    expect((box.min.x + box.max.x) / 2).toBeCloseTo(0, 6);
    expect((box.min.z + box.max.z) / 2).toBeCloseTo(0, 6);
    expect(box.max.y - box.min.y).toBeCloseTo(3, 6);
  });

  it('brings a giant and a speck to four metres on the longest side', () => {
    const giant = boxScene(60, 2, 2);
    normaliseScene(giant);
    expect(new THREE.Box3().setFromObject(giant).getSize(new THREE.Vector3()).x).toBeCloseTo(4, 6);

    const speck = boxScene(0.1, 0.05, 0.05);
    normaliseScene(speck);
    expect(new THREE.Box3().setFromObject(speck).getSize(new THREE.Vector3()).x).toBeCloseTo(4, 6);
  });
});

describe('placementMatrix', () => {
  it('scales, then turns in the game order, then moves', () => {
    const m = placementMatrix(placement({ position: { x: 5, y: 1, z: -2 }, rotationDeg: { x: 0, y: 90, z: 0 }, scale: { x: 2, y: 2, z: 2 } }));
    // A point one metre along local +x, scaled to two, turned a quarter about Y (x -> -z), then moved.
    const p = new THREE.Vector3(1, 0, 0).applyMatrix4(m);
    expect(p.x).toBeCloseTo(5, 6);
    expect(p.y).toBeCloseTo(1, 6);
    expect(p.z).toBeCloseTo(-4, 6);
  });

  it('composes pitch and yaw in Z X Y order, as the studio does', () => {
    const m = placementMatrix(placement({ rotationDeg: { x: 30, y: 45, z: 10 } }));
    const expected = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(THREE.MathUtils.degToRad(30), THREE.MathUtils.degToRad(45), THREE.MathUtils.degToRad(10), 'ZXY'));
    for (let i = 0; i < 16; i++) expect(m.elements[i]).toBeCloseTo(expected.elements[i] as number, 6);
  });
});

describe('instancing', () => {
  it('groups placements by file, keeping their order', () => {
    const groups = groupByUrl([placement({ url: 'a' }), placement({ url: 'b' }), placement({ url: 'a', position: { x: 1, y: 0, z: 0 } })]);
    expect([...groups.keys()]).toEqual(['a', 'b']);
    expect(groups.get('a')).toHaveLength(2);
  });

  it('draws every placement of a file as one instanced mesh', () => {
    const template = templateOf(boxScene(1, 1, 1));
    const meshes = buildInstances(template, [placement(), placement({ position: { x: 3, y: 0, z: 0 } }), placement({ position: { x: 6, y: 0, z: 0 } })]);
    expect(meshes).toHaveLength(1);
    expect(meshes[0]?.count).toBe(3);
  });

  it('puts an instance where the placement says, with the model standing on its own floor', () => {
    const template = templateOf(boxScene(2, 2, 2, [0, 5, 0]));
    const [mesh] = buildInstances(template, [placement({ position: { x: 10, y: 1, z: 4 } })]);
    const m = new THREE.Matrix4();
    mesh?.getMatrixAt(0, m);
    // The box's centre sits 1 m up on its normalised floor, so in the world it is 1 + 1 high.
    const centre = new THREE.Vector3(0, 0, 0).applyMatrix4(m);
    expect(centre.x).toBeCloseTo(10, 6);
    expect(centre.y).toBeCloseTo(2, 6);
    expect(centre.z).toBeCloseTo(4, 6);
  });

  it('is culled by a bound that holds every instance, so nothing vanishes at an angle', () => {
    const template = templateOf(boxScene(2, 2, 2));
    // Spread over the map, in all three axes, with a rotation and a scale among them.
    const placements = [
      placement({ position: { x: -55, y: 0, z: -40 } }),
      placement({ position: { x: 52, y: 3, z: 47 }, rotationDeg: { x: 0, y: 37, z: 0 }, scale: { x: 2, y: 3, z: 2 } }),
      placement({ position: { x: -10, y: 11, z: 58 } }),
      placement({ position: { x: 33, y: 0, z: -57 }, scale: { x: 4, y: 1, z: 1 } }),
    ];
    const [mesh] = buildInstances(template, placements);
    expect(mesh).toBeDefined();
    if (mesh === undefined) return;
    expect(mesh.frustumCulled).toBe(true);
    const sphere = mesh.boundingSphere;
    const box = mesh.boundingBox;
    expect(sphere).not.toBeNull();
    expect(box).not.toBeNull();
    if (sphere === null || box === null) return;

    // Every corner of every instance is inside both: the whole point of an exact bound.
    const m = new THREE.Matrix4();
    const corner = new THREE.Vector3();
    const geometryBox = mesh.geometry.boundingBox ?? new THREE.Box3().setFromBufferAttribute(mesh.geometry.getAttribute('position') as THREE.BufferAttribute);
    for (let i = 0; i < placements.length; i++) {
      mesh.getMatrixAt(i, m);
      for (const x of [geometryBox.min.x, geometryBox.max.x]) {
        for (const y of [geometryBox.min.y, geometryBox.max.y]) {
          for (const z of [geometryBox.min.z, geometryBox.max.z]) {
            corner.set(x, y, z).applyMatrix4(m);
            expect(sphere.distanceToPoint(corner), `instance ${i} leaves the sphere`).toBeLessThanOrEqual(1e-4);
            expect(box.distanceToPoint(corner), `instance ${i} leaves the box`).toBeLessThanOrEqual(1e-4);
          }
        }
      }
    }

    // And it is a *frustum* answer, not just a number: a camera looking at the far instance sees
    // the mesh, and one standing past the whole set and looking away from it does not.
    const camera = new THREE.PerspectiveCamera(70, 1, 0.1, 300);
    camera.position.set(-10, 11, 40);
    camera.lookAt(-10, 11, 58);
    camera.updateMatrixWorld(true);
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    );
    expect(frustum.intersectsObject(mesh)).toBe(true);
    camera.position.set(0, 5, 200);
    camera.lookAt(0, 5, 400);
    camera.updateMatrixWorld(true);
    const away = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    );
    expect(away.intersectsObject(mesh)).toBe(false);
  });

  it('keeps the file\'s PBR material, with every map on it', () => {
    const source = new THREE.MeshStandardMaterial({
      color: 0x336699,
      metalness: 0.85,
      roughness: 0.55,
      map: new THREE.Texture(),
      normalMap: new THREE.Texture(),
      roughnessMap: new THREE.Texture(),
      metalnessMap: new THREE.Texture(),
    });
    const scene = new THREE.Group();
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), source));
    const template = templateOf(scene);
    const material = template.meshes[0]?.material as THREE.MeshStandardMaterial;
    expect(material.isMeshStandardMaterial).toBe(true);
    expect(material.color.getHex()).toBe(0x336699);
    // Lambert carried the first two and dropped the rest. That is the whole change.
    expect(material.metalness).toBe(0.85);
    expect(material.roughness).toBe(0.55);
    expect(material.roughnessMap).toBe(source.roughnessMap);
    expect(material.metalnessMap).toBe(source.metalnessMap);
    expect(material.normalMap).toBe(source.normalMap);
  });

  it('frees every map it loaded, not the three Lambert could hold', () => {
    const maps = {
      map: new THREE.Texture(),
      normalMap: new THREE.Texture(),
      roughnessMap: new THREE.Texture(),
      metalnessMap: new THREE.Texture(),
      aoMap: new THREE.Texture(),
      emissiveMap: new THREE.Texture(),
    };
    const scene = new THREE.Group();
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial(maps)));
    const template = templateOf(scene);
    for (const [slot, texture] of Object.entries(maps)) {
      expect(template.disposables.includes(texture), `${slot} is leaked`).toBe(true);
    }
  });
});

// --------------------------------------------------------------- the gate sees every file

/**
 * What `load` hands the sink, which is the one thing easy to get wrong here: the task that can
 * *reject*. Hand over the caught one instead and the gate counts every 404 as a success, the
 * loading screen reaches 100% over a map that drew nothing, and nothing says so.
 */
describe('what the loading gate is told', () => {
  function placed(url: string, x: number): ModelDef {
    return {
      url,
      position: { x, y: 0, z: 0 },
      rotationDeg: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    };
  }

  beforeEach(() => {
    loadAsyncStub.mockReset();
  });

  it('registers one task a file, and a file that fails is a file that is done', async () => {
    const loaded: string[] = [];
    loadAsyncStub.mockImplementation(async (url: string) => {
      loaded.push(url);
      if (url === 'gone.glb') throw new Error('404');
      return { scene: new THREE.Group() };
    });

    const gate = new LoadGate();
    const root = new THREE.Group();
    new THREE.Scene().add(root);
    const def = { models: [placed('good.glb', 0), placed('gone.glb', 1)] } as unknown as MapDef;
    await new MapModels(newModelCache()).load(root, def, gate);

    expect([...loaded].sort()).toEqual(['gone.glb', 'good.glb']);
    expect(await gate.whenOpen()).toEqual({ done: 2, total: 2, failed: 1, ratio: 1 });
  });

  it('counts a file once however many placements it has', async () => {
    loadAsyncStub.mockImplementation(async () => ({ scene: new THREE.Group() }));
    const gate = new LoadGate();
    const root = new THREE.Group();
    new THREE.Scene().add(root);
    const def = {
      models: [placed('one.glb', 0), placed('one.glb', 1), placed('one.glb', 2)],
    } as unknown as MapDef;
    await new MapModels(newModelCache()).load(root, def, gate);

    // Three placements, one file, one fetch: the whole point of grouping by url.
    expect(gate.progress.total).toBe(1);
  });

  it('places into a root that is not in a scene yet', async () => {
    // A launch reads its map's scenery while the pictures are up, before the map is put
    // in the scene. Asking whether the root had a parent read as "is the world still
    // there" and is not: it threw away every placement and left a map with its ground
    // and none of its buildings (the human, 2026-12-14).
    loadAsyncStub.mockImplementation(async () => ({ scene: boxScene(1, 1, 1) }));
    const root = new THREE.Group();
    expect(root.parent).toBeNull();
    const def = { models: [placed('house.glb', 0)] } as unknown as MapDef;

    const added = await new MapModels(newModelCache()).load(root, def);

    expect(added).toBe(1);
    expect(root.children.length).toBe(1);
  });

  it('places nothing once it has been disposed, which is what says the owner is gone', async () => {
    let release = (): void => undefined;
    loadAsyncStub.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { scene: boxScene(1, 1, 1) };
    });
    const root = new THREE.Group();
    new THREE.Scene().add(root);
    const models = new MapModels(newModelCache());
    const def = { models: [placed('house.glb', 0)] } as unknown as MapDef;

    const run = models.load(root, def);
    models.dispose();
    release();

    expect(await run).toBe(0);
    expect(root.children.length).toBe(0);
  });
});

// ------------------------------------------------------------- one read, however many worlds

describe('files shared between worlds', () => {
  function placed(url: string, x = 0): ModelDef {
    return { url, position: { x, y: 0, z: 0 }, rotationDeg: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } };
  }
  function mapOf(...urls: string[]): MapDef {
    return { models: urls.map((u, i) => placed(u, i)) } as unknown as MapDef;
  }
  /** Every geometry that has been freed, so a test can see what a world's going took with it. */
  const freed = new Set<THREE.BufferGeometry>();
  function watch(root: THREE.Object3D): THREE.BufferGeometry[] {
    const out: THREE.BufferGeometry[] = [];
    root.traverse((o) => {
      const mesh = o as THREE.InstancedMesh;
      if (mesh.isInstancedMesh !== true) return;
      out.push(mesh.geometry);
      mesh.geometry.addEventListener('dispose', () => freed.add(mesh.geometry));
    });
    return out;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    freed.clear();
    loadAsyncStub.mockReset();
    loadAsyncStub.mockImplementation(async () => ({ scene: boxScene(1, 1, 1) }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads a file once for the menu\'s map and the launch\'s, and draws it in both', async () => {
    const cache = newModelCache();
    const menu = new THREE.Group();
    const launch = new THREE.Group();
    await new MapModels(cache).load(menu, mapOf('a.glb', 'b.glb'));
    await new MapModels(cache).load(launch, mapOf('a.glb', 'b.glb'));

    expect(loadAsyncStub).toHaveBeenCalledTimes(2);
    expect(menu.children.length).toBe(2);
    expect(launch.children.length).toBe(2);
    // The same geometry on the GPU, drawn by two worlds.
    const a = menu.children[0] as THREE.InstancedMesh;
    const b = launch.children[0] as THREE.InstancedMesh;
    expect(a.geometry).toBe(b.geometry);
    expect(a.material).toBe(b.material);
  });

  it('shares one read between two worlds that ask while it is still going', async () => {
    const cache = newModelCache();
    let finish = (): void => undefined;
    loadAsyncStub.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { scene: boxScene(1, 1, 1) };
    });
    const one = new THREE.Group();
    const two = new THREE.Group();
    const first = new MapModels(cache).load(one, mapOf('a.glb'));
    const second = new MapModels(cache).load(two, mapOf('a.glb'));
    finish();
    await Promise.all([first, second]);

    expect(loadAsyncStub).toHaveBeenCalledTimes(1);
    expect(one.children.length + two.children.length).toBe(2);
  });

  it('frees a file when the last world drawing it goes, not the first', async () => {
    const cache = newModelCache();
    const menu = new THREE.Group();
    const launch = new THREE.Group();
    const first = new MapModels(cache);
    const second = new MapModels(cache);
    await first.load(menu, mapOf('a.glb'));
    await second.load(launch, mapOf('a.glb'));
    const geometries = watch(menu);

    first.dispose();
    vi.advanceTimersByTime(IDLE_MS * 2);
    expect(geometries.every((g) => !freed.has(g))).toBe(true);

    second.dispose();
    // Not yet: it is kept for a successor, for IDLE_MS.
    expect(geometries.every((g) => !freed.has(g))).toBe(true);
    vi.advanceTimersByTime(IDLE_MS + 1);
    expect(geometries.every((g) => freed.has(g))).toBe(true);
  });

  it('keeps a let-go file for the world that comes next, and for no longer than that', async () => {
    const cache = newModelCache();
    const menu = new THREE.Group();
    const backdrop = new MapModels(cache);
    await backdrop.load(menu, mapOf('a.glb'));
    const geometries = watch(menu);
    backdrop.dispose();

    // The launch arrives a few seconds later, still inside the window.
    vi.advanceTimersByTime(IDLE_MS / 2);
    const launch = new THREE.Group();
    await new MapModels(cache).load(launch, mapOf('a.glb'));
    vi.advanceTimersByTime(IDLE_MS * 3);

    expect(loadAsyncStub).toHaveBeenCalledTimes(1);
    expect(geometries.every((g) => !freed.has(g))).toBe(true);
    expect(launch.children.length).toBe(1);
  });

  it('frees the last map\'s idle files the moment a different map starts to load', async () => {
    const cache = newModelCache();
    const old = new MapModels(cache);
    const oldRoot = new THREE.Group();
    await old.load(oldRoot, mapOf('old.glb'));
    const oldGeometries = watch(oldRoot);
    old.dispose();
    expect(cache.report()).toEqual({ files: 1, leased: 0, idle: 1 });

    // No waiting for the timer: a map that wants other files does not sit beside this one's.
    await new MapModels(cache).load(new THREE.Group(), mapOf('new.glb'));

    expect(oldGeometries.every((g) => freed.has(g))).toBe(true);
    expect(cache.report()).toEqual({ files: 1, leased: 1, idle: 0 });
  });

  it('does not free a file another world is still drawing when a different map loads', async () => {
    const cache = newModelCache();
    const live = new MapModels(cache);
    const liveRoot = new THREE.Group();
    await live.load(liveRoot, mapOf('live.glb'));
    const liveGeometries = watch(liveRoot);

    await new MapModels(cache).load(new THREE.Group(), mapOf('other.glb'));

    expect(liveGeometries.every((g) => !freed.has(g))).toBe(true);
    expect(cache.report().leased).toBe(2);
  });

  it('forgets a file that failed, so that asking again reads it again', async () => {
    const cache = newModelCache();
    loadAsyncStub.mockImplementationOnce(async () => {
      throw new Error('404');
    });
    const root = new THREE.Group();
    await new MapModels(cache).load(root, mapOf('flaky.glb'));
    expect(root.children.length).toBe(0);

    await new MapModels(cache).load(root, mapOf('flaky.glb'));
    expect(loadAsyncStub).toHaveBeenCalledTimes(2);
    expect(root.children.length).toBe(1);
  });
});
