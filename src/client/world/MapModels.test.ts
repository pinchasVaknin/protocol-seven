import * as THREE from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapDef, ModelDef } from '../../shared/world/maps/types';
import { LoadGate } from './LoadGate';
import { MapModels, buildInstances, groupByUrl, normaliseScene, placementMatrix, templateOf } from './MapModels';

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
    await new MapModels().load(root, def, gate);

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
    await new MapModels().load(root, def, gate);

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

    const added = await new MapModels().load(root, def);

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
    const models = new MapModels();
    const def = { models: [placed('house.glb', 0)] } as unknown as MapDef;

    const run = models.load(root, def);
    models.dispose();
    release();

    expect(await run).toBe(0);
    expect(root.children.length).toBe(0);
  });
});
