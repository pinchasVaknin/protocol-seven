/**
 * A map's scenery, drawn from model files (2026-12-10).
 *
 * A map made in the studio places hundreds of models — 370 on the first one — and they are
 * thirty-eight files. Cloning each into the scene would be 370 groups of draw calls; instead
 * every file is read once and **every placement of it is one instance of the same mesh**, so a
 * map pays one draw call per mesh of each distinct file and not one per placement.
 *
 * ## What the studio did to a model, repeated here
 *
 * The studio does not place a file as it is. `normalizeLoadedModel` stands the model on its own
 * floor, centred on its footprint, and shrinks or grows anything under 0.4 m or over 25 m to
 * 4 m. A placement's position, rotation and scale are then those of the wrapper around that
 * normalised model, so a file placed here without the same step lands somewhere else. This file
 * does the same step, with the same numbers, and a test holds it to the studio's arithmetic.
 *
 * ## What it does not do
 *
 * It does not collide. A model is a picture; what stops a player is the `hidden` brushes the
 * importer wrote beside it. A file that fails to load leaves its collision standing invisible,
 * which is a worse picture and an identical game — the same bargain `PropModels` makes.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { logger } from '../../shared/core/Log';
import type { MapDef, ModelDef } from '../../shared/world/maps/types';
import type { LoadSink } from './LoadGate';
import { ModelCache, type ModelLease } from './ModelCache';
import { freezeSubtree } from './StaticMatrices';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** One mesh of a loaded file: its geometry, its material, and where it sits in the normalised model. */
export interface TemplateMesh {
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.Material;
  readonly matrix: THREE.Matrix4;
}

/** A file, read and normalised. Shared by every placement of it. */
export interface ModelTemplate {
  readonly meshes: readonly TemplateMesh[];
  /** Everything this template made, so the world that loaded it can free it. */
  readonly disposables: readonly { dispose(): void }[];
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const log = logger('MapModels');

/** The studio's bounds: a model outside them is brought to `NORMAL_SIZE` on its longest side. */
const TOO_BIG = 25;
const TOO_SMALL = 0.4;
const NORMAL_SIZE = 4;

const DEG = Math.PI / 180;
//#endregion

// ====================================== CLASS MapModels ======================================= \\
//#region Class MapModels
export class MapModels {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly meshes: THREE.InstancedMesh[] = [];
  /** One lease per file this world draws; the cache frees a template when the last is gone. */
  private readonly leases: ModelLease[] = [];
  private disposed = false;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  /** `cache` is the game's one cache; a test hands in its own over a fake loader. */
  constructor(private readonly cache: ModelCache = modelCache) {}
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Fetch every distinct file the map places and add its instances to `root` as each arrives.
   *
   * Not on the critical path: the match is already running, and until a file lands its
   * placements are simply not drawn. Resolves with how many instanced meshes were added.
   */
  /**
   * Every file of the map, read once each, with a mesh per distinct shape in it.
   *
   * `sink` is how a loading screen learns that this is happening: one task per file, so the
   * progress it shows is the real file count and not a guess. The task handed over is the one
   * that can reject, which is what lets the sink tell a file that failed from one that landed
   * -- the failure is swallowed here, where the consequence is known and logged.
   */
  async load(root: THREE.Object3D, def: MapDef, sink?: LoadSink): Promise<number> {
    const groups = groupByUrl(def.models ?? []);
    let added = 0;
    const tasks = [...groups].map(async ([url, placements]) => {
      const task = this.loadOne(root, url, placements);
      sink?.add(url, task);
      try {
        added += await task;
      } catch (error) {
        log.warn(`${url} did not load; its placements stay undrawn. ${String(error)}`);
      }
    });
    // Every file has been asked for by now (each `loadOne` leases before its first await), so a
    // template that is idle and not among them belongs to some other map and goes: one map's
    // scenery is on the GPU at a time, however recently the last one was let go.
    this.cache.evictIdleExcept(new Set(groups.keys()));
    await Promise.all(tasks);
    return added;
  }

  dispose(): void {
    this.disposed = true;
    for (const mesh of this.meshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    this.meshes.length = 0;
    for (const lease of this.leases) lease.release();
    this.leases.length = 0;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \
  //#region Private Methods
  /** One file: read it, instance its placements, answer how many meshes it added. May reject. */
  private async loadOne(root: THREE.Object3D, url: string, placements: ModelDef[]): Promise<number> {
    return this.place(root, await this.cache.acquire(url), placements);
  }

  /** One file's placements into the scene. Answers how many meshes it added. */
  private place(root: THREE.Object3D, lease: ModelLease, placements: ModelDef[]): number {
    // The world may be gone by the time a file lands, and `disposed` is what says so. It
    // used to ask whether the root was still in a scene as well, which read as the same
    // question and is not: a launch reads its map's scenery before the map is put in the
    // scene at all, so that test threw away every placement of every file and handed over
    // a map with its ground and none of its buildings. Both owners of this object dispose
    // it when they go -- the world in `MatchWorld.dispose`, a dropped launch in
    // `Game.cancelSoloLaunch` -- so the flag alone is the whole of the question.
    if (this.disposed) {
      lease.release();
      return 0;
    }
    this.leases.push(lease);
    let added = 0;
    for (const mesh of buildInstances(lease.template, placements)) {
      this.meshes.push(mesh);
      root.add(mesh);
      freezeSubtree(mesh);
      added += 1;
    }
    return added;
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** The placements of one file, keyed by file, in the order the map lists them. */
export function groupByUrl(models: readonly ModelDef[]): Map<string, ModelDef[]> {
  const out = new Map<string, ModelDef[]>();
  for (const m of models) {
    const list = out.get(m.url);
    if (list === undefined) out.set(m.url, [m]);
    else list.push(m);
  }
  return out;
}

/**
 * A placement as a matrix: scale, then the game's rotation order (Z X Y), then position.
 * Rotations are degrees, as the studio wrote them.
 */
export function placementMatrix(def: ModelDef, out: THREE.Matrix4 = new THREE.Matrix4()): THREE.Matrix4 {
  const quaternion = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(def.rotationDeg.x * DEG, def.rotationDeg.y * DEG, def.rotationDeg.z * DEG, 'ZXY'),
  );
  return out.compose(
    new THREE.Vector3(def.position.x, def.position.y, def.position.z),
    quaternion,
    new THREE.Vector3(def.scale.x, def.scale.y, def.scale.z),
  );
}

/**
 * The studio's `normalizeLoadedModel`: stand the model on y = 0, centred on its footprint, and
 * bring an out-of-range size to 4 m. Returns the root's transform, already applied to `scene`.
 */
export function normaliseScene(scene: THREE.Object3D): void {
  scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(scene);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z, 0.001);
  const normScale = maxDim > TOO_BIG || maxDim < TOO_SMALL ? NORMAL_SIZE / maxDim : 1;
  scene.position.set(-center.x * normScale, -box.min.y * normScale, -center.z * normScale);
  scene.scale.multiplyScalar(normScale);
  scene.updateMatrixWorld(true);
}

/** Every static mesh of a normalised scene, on the materials its file describes. */
export function templateOf(scene: THREE.Object3D): ModelTemplate {
  normaliseScene(scene);
  const meshes: TemplateMesh[] = [];
  const disposables: { dispose(): void }[] = [];
  const converted = new Map<THREE.Material, THREE.Material>();
  scene.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || (node as THREE.SkinnedMesh).isSkinnedMesh) return;
    const source = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    if (source === undefined) return;
    let material = converted.get(source);
    if (material === undefined) {
      material = toSceneryMaterial(source);
      converted.set(source, material);
      disposables.push(material);
      const pbr = material as THREE.MeshStandardMaterial;
      // Every map the file carries, so a template frees what it loaded and not a subset of it.
      // A map two materials of one file share is pushed twice, which three treats as one free.
      const maps = [pbr.map, pbr.normalMap, pbr.roughnessMap, pbr.metalnessMap, pbr.aoMap, pbr.emissiveMap, pbr.alphaMap];
      for (const texture of maps) {
        if (texture !== null && texture !== undefined) disposables.push(texture);
      }
    }
    meshes.push({ geometry: mesh.geometry, material, matrix: mesh.matrixWorld.clone() });
    disposables.push(mesh.geometry);
  });
  return { meshes, disposables };
}

/** One instanced mesh per mesh of the file, one instance per placement. */
export function buildInstances(template: ModelTemplate, placements: readonly ModelDef[]): THREE.InstancedMesh[] {
  const wrapper = new THREE.Matrix4();
  const instance = new THREE.Matrix4();
  return template.meshes.map((part) => {
    const mesh = new THREE.InstancedMesh(part.geometry, part.material, placements.length);
    placements.forEach((placement, i) => {
      placementMatrix(placement, wrapper);
      mesh.setMatrixAt(i, instance.multiplyMatrices(wrapper, part.matrix));
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    /**
     * Culled by the bound of **every instance**, not by the file's own geometry.
     *
     * This was switched off with the reasoning that a map's placements are spread over all of
     * it, so one bound would cull nothing useful. The reasoning was right about the benefit and
     * wrong about the remedy, because the bound that is wrong is the *default* one: an
     * InstancedMesh with no bound of its own is culled by its geometry's sphere at the mesh's
     * origin, which is one model's worth of space at the middle of the map, and every placement
     * outside it vanishes at some angle. Computing the sphere and the box over the instance
     * matrices -- after they are all written, which is why this comes last -- makes culling
     * exact: a mesh is dropped only when no instance of it can be in view.
     *
     * Measured rather than assumed (2026-12-15, map 1, 60 poses, GPU timer queries over the
     * whole frame including shadows): this and the file's instances cut triangles by 5% and
     * draw calls by 4%. Splitting each file into spatial cells so that culling could do more
     * was tried at 40 m and 60 m: it cut triangles by 16% and added 20-30% draw calls, and the
     * GPU time was inside the 1 ms the same pose measures from one run to the next. So the
     * bound is exact and the meshes are not split; a scene with a deeper map is where that
     * would be worth trying again.
     */
    mesh.computeBoundingSphere();
    mesh.computeBoundingBox();
    mesh.frustumCulled = true;
    mesh.name = `model:${placements[0]?.url ?? ''}`;
    return mesh;
  });
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * A file read into a template. Not called by a world: `modelCache` calls it once per file, and
 * a world holds a lease on the result (see `ModelCache`).
 */
function loadTemplate(url: string): Promise<ModelTemplate> {
  return new GLTFLoader().loadAsync(url).then((gltf) => templateOf(gltf.scene));
}

function disposeTemplate(template: ModelTemplate): void {
  for (const d of template.disposables) d.dispose();
}

/** A cache over the real reader. A test makes its own so that no file outlives the test that read it. */
export function newModelCache(): ModelCache {
  return new ModelCache(loadTemplate, disposeTemplate);
}

/** The game's one cache of model files: the menu's map, the launch, the arena and a rematch share it. */
export const modelCache = newModelCache();

/**
 * The game's surface model for a file's PBR material: the file's own, kept whole.
 *
 * This used to build a `MeshLambertMaterial` from four of the source's fields. Lambert carries
 * `map` and `normalMap`, so colour and relief did survive -- but **metalness and roughness did
 * not**, and 52 of Crownstone's 160 materials describe themselves with them: 33 through a
 * metallic-roughness map and 19 more through a factor, every iron hinge, strap, nail and gate.
 * Lambert has no BRDF to spend them on, so all of it came out as flat diffuse paint and the
 * studio's own preview and the game disagreed about what the map looked like (the human,
 * 2026-12-15: *"restore full `MeshStandardMaterial` so the game shows the roughness and the
 * metallicity too"*).
 *
 * So nothing is converted now. `GLTFLoader` has already built the material the file describes,
 * with every map, factor, texture transform and extension on it, and that material is what the
 * template keeps. Copying field by field is how a map gets lost; the fields this *does* set are
 * the two the game has an opinion about, and they are set on the loader's material rather than
 * on a copy of it.
 *
 * The cost is real and was measured rather than guessed: see the part report of 2026-12-15.
 * Note too that there is no `scene.environment` behind this, so a metal here is lit by the sun
 * and not by a sky -- a dark hinge with a highlight, which is nearer the truth than the flat
 * grey Lambert gave it.
 */
function toSceneryMaterial(source: THREE.Material): THREE.Material {
  const material = source as THREE.MeshStandardMaterial;
  // Banding across a large flat wall under one directional light, for free.
  material.dithering = true;
  return material;
}
//#endregion
