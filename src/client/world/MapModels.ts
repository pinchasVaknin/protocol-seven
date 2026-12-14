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
  private readonly templates: ModelTemplate[] = [];
  private disposed = false;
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
    await Promise.all(
      [...groups].map(async ([url, placements]) => {
        const task = this.loadOne(root, url, placements);
        sink?.add(url, task);
        try {
          added += await task;
        } catch (error) {
          log.warn(`${url} did not load; its placements stay undrawn. ${String(error)}`);
        }
      }),
    );
    return added;
  }

  dispose(): void {
    this.disposed = true;
    for (const mesh of this.meshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    this.meshes.length = 0;
    for (const template of this.templates) disposeTemplate(template);
    this.templates.length = 0;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \
  //#region Private Methods
  /** One file: read it, instance its placements, answer how many meshes it added. May reject. */
  private async loadOne(root: THREE.Object3D, url: string, placements: ModelDef[]): Promise<number> {
    return this.place(root, await loadTemplate(url), placements);
  }

  /** One template's placements into the scene. Answers how many meshes it added. */
  private place(root: THREE.Object3D, template: ModelTemplate, placements: ModelDef[]): number {
    // The world may be gone by the time a file lands, and `disposed` is what says so. It
    // used to ask whether the root was still in a scene as well, which read as the same
    // question and is not: a launch reads its map's scenery before the map is put in the
    // scene at all, so that test threw away every placement of every file and handed over
    // a map with its ground and none of its buildings. Both owners of this object dispose
    // it when they go -- the world in `MatchWorld.dispose`, a dropped launch in
    // `Game.cancelSoloLaunch` -- so the flag alone is the whole of the question.
    if (this.disposed) {
      disposeTemplate(template);
      return 0;
    }
    this.templates.push(template);
    let added = 0;
    for (const mesh of buildInstances(template, placements)) {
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

/** Every static mesh of a normalised scene, with its material turned into the game's Lambert. */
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
      material = toLambert(source);
      converted.set(source, material);
      disposables.push(material);
      const lambert = material as THREE.MeshLambertMaterial;
      for (const texture of [lambert.map, lambert.normalMap, lambert.emissiveMap]) {
        if (texture !== null) disposables.push(texture);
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
    // A map's placements are spread over all of it, so one bound would cull nothing useful.
    mesh.frustumCulled = false;
    mesh.name = `model:${placements[0]?.url ?? ''}`;
    return mesh;
  });
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * A template belongs to the world that loaded it, which frees it. A second world on the same map
 * reads the files again; the browser's HTTP cache makes that a decode and not a download, and it
 * means no template is ever shared by two worlds that dispose at different times.
 */
function loadTemplate(url: string): Promise<ModelTemplate> {
  return new GLTFLoader().loadAsync(url).then((gltf) => templateOf(gltf.scene));
}

function disposeTemplate(template: ModelTemplate): void {
  for (const d of template.disposables) d.dispose();
}

/** The game's surface model for a file's PBR material: Lambert, with the same maps. */
function toLambert(source: THREE.Material): THREE.Material {
  const m = source as THREE.MeshStandardMaterial;
  const material = new THREE.MeshLambertMaterial({
    color: m.color ?? new THREE.Color(0xffffff),
    map: m.map ?? null,
    normalMap: m.normalMap ?? null,
    emissive: m.emissive ?? new THREE.Color(0x000000),
    emissiveMap: m.emissiveMap ?? null,
    emissiveIntensity: m.emissiveIntensity ?? 1,
    transparent: m.transparent,
    opacity: m.opacity,
    alphaTest: m.alphaTest,
    side: m.side,
    vertexColors: m.vertexColors,
    dithering: true,
  });
  if (m.normalScale !== undefined) material.normalScale.copy(m.normalScale);
  material.name = m.name;
  return material;
}
//#endregion
