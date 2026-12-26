// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { logger } from '../../shared/core/Log';
import { gpuWarmup } from '../engine/GpuWarmup';
import {
  ATTACHMENT_PART_IDS,
  ATTACHMENT_PART_OWN_SOCKETS,
  EQUIPMENT_SOCKET_NODES,
  equipmentAssetId,
  hasWeaponAsset,
  hasWeaponTemplate,
  HANDS_ASSET_ID,
  KNIFE_ASSET_ID,
  SHIELD_ASSET_ID,
  SHIELD_SOCKET_NODES,
  weaponLodUrl,
  weaponAssetUrl,
  WEAPON_ASSET_VERSION,
  WEAPON_GROUP_NODES,
  WEAPON_SOCKET_NODES,
  type AttachmentPartId,
  type EquipmentSocketNode,
  type ShieldSocketNode,
  type WeaponGroupNode,
  type WeaponSocketNode,
} from './WeaponAssetCatalog';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/**
 * A parsed weapon file, validated against the contract, shared by every instance built from it.
 *
 * The scene is the template — `WeaponMesh.buildFromTemplate` clones it per viewmodel, and a
 * clone shares geometry and materials with its source, so ten previews of the same rifle hold
 * one set of GPU resources. The node maps are the contract's names resolved once, at load,
 * where a missing one is an error with the file's name in it rather than a reload that drops
 * nothing at match time.
 */
export interface WeaponAssetTemplate {
  readonly weaponId: string;
  readonly scene: THREE.Object3D;
  /** Local-space positions of the sockets, read once so an instance need not search for them. */
  readonly sockets: Readonly<Record<WeaponSocketNode, THREE.Vector3>>;
}

/**
 * A parsed pack part (stage 2): the `part` group under a root named for it, and the sockets
 * of its own — the optic's sight line, the suppressor's new muzzle — read once.
 */
export interface AttachmentPartTemplate {
  readonly partId: AttachmentPartId;
  readonly scene: THREE.Object3D;
  readonly sockets: Readonly<Partial<Record<'socket_sight' | 'socket_muzzle', THREE.Vector3>>>;
}

/**
 * A piece of equipment's file (2026-09-24): the root, and the two points a hand goes to.
 *
 * `pin` and `lever` are not listed because nothing reads them by name from here — the world
 * hides them on a thrown body and the viewmodel takes them off as the throw runs, both by
 * looking them up on their own clone.
 */
export interface EquipmentAssetTemplate {
  readonly equipmentId: string;
  readonly scene: THREE.Object3D;
  readonly sockets: Readonly<Partial<Record<EquipmentSocketNode, THREE.Vector3>>>;
}

/**
 * The riot shield's file (2026-09-27): the root and the points a hand can take it by.
 *
 * Separate from `WeaponAssetTemplate` because it is a different contract, not a weaker one —
 * a plate has no muzzle to carry and no magazine to drop, so the weapon template's fields
 * would all be lies with a vector in them.
 */
export interface ShieldAssetTemplate {
  readonly scene: THREE.Object3D;
  readonly sockets: Readonly<Partial<Record<ShieldSocketNode, THREE.Vector3>>>;
}

/** A weapon's file for the bodies (stage 3): the LOD's root and the two hand points it carries. */
export interface WeaponLodTemplate {
  readonly weaponId: string;
  readonly scene: THREE.Object3D;
  readonly gripAnchor: THREE.Vector3;
  readonly supportAnchor: THREE.Vector3;
  /** Null for the shield, which has no barrel. */
  readonly muzzleAnchor: THREE.Vector3 | null;
}

export type WeaponAssetStatus = 'idle' | 'loading' | 'ready' | 'error' | 'none';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const log = logger('WeaponAssets');

/** The bones `ViewmodelHands` poses, as the build names them. */
const HANDS_BONES = ['upperarm_R', 'lowerarm_R', 'hand_R', 'upperarm_L', 'lowerarm_L', 'hand_L'] as const;

/** What every loader answers with once the page is being torn down. */
const DISPOSED_MESSAGE = 'Weapon asset service has been disposed.';
//#endregion

// ================================== CLASS WeaponAssetService ================================== \\
//#region Class WeaponAssetService
/**
 * Application-lifetime owner of the parsed weapon templates (M19, stage 1).
 *
 * The shape is `CharacterAssetService`'s, for the same reasons: one fetch and one parse per
 * file for the life of the page, a promise cache so two callers in one frame share a request, a
 * failed request evicted so a retry can try again, and a synchronous read (`template`) for the
 * callers that build models on a frame — `ClientMatch` builds both slots in its constructor and
 * cannot await, so a match that finds no template yet builds the procedural model and asks
 * `preload` to tell it when the file lands.
 *
 * `WeaponPreview` used to do the same on a hover and stopped (2026-10-18): a stand-in that is
 * replaced a moment later is a pop, and a shop screen has nothing to lose by waiting. It asks
 * `statusFor`, shows nothing until `preload` resolves, and falls back to the primitives only
 * when the status says `error` or `none`.
 *
 * What it does *not* do is decide which weapons have files: that is `WeaponAssetCatalog`'s
 * list, and `weaponAssetUrl` never sees an id outside it. `Game` warms the equipped loadout's
 * weapons while the menu is up, so a match usually starts with its templates ready; when it
 * does not, the match starts on the procedural viewmodel and upgrades in place.
 *
 * **The pack rides with the first weapon** (stage 2). A weapon's `preload` also fetches the
 * four attachment parts — a megabyte, once — and `template` answers null until the pack is
 * there too, so a model built from a file always has every part it might mount. Half a state
 * (the rifle with a suppressor that has not arrived) is not one the builder has to handle.
 *
 * Every loader below is the same five steps — refuse if torn down, answer at once if the file
 * is already in hand, join the request in flight if there is one, parse and adopt what arrives,
 * and let the slot go however it settles. What differs between them is only the contract the
 * file is held to, and that is what each `adopt…` says.
 */
export class WeaponAssetService {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly loader = new GLTFLoader();
  private readonly templates = new Map<string, WeaponAssetTemplate>();
  private readonly parts = new Map<AttachmentPartId, AttachmentPartTemplate>();
  private packTask: Promise<void> | null = null;
  private knifeScene: THREE.Object3D | null = null;
  private knifeTask: Promise<void> | null = null;
  private shieldTemplate: ShieldAssetTemplate | null = null;
  private shieldTask: Promise<void> | null = null;
  private handsScene: THREE.Object3D | null = null;
  private handsTask: Promise<void> | null = null;
  private readonly equipment_ = new Map<string, EquipmentAssetTemplate>();
  private readonly equipmentTasks = new Map<string, Promise<void>>();
  private readonly lods = new Map<string, WeaponLodTemplate>();
  private readonly lodTasks = new Map<string, Promise<void>>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly statuses = new Map<string, WeaponAssetStatus>();
  private disposed = false;
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * The template for a weapon, if its file and the pack have arrived; null builds the
   * procedural model.
   */
  template(weaponId: string): WeaponAssetTemplate | null {
    if (this.disposed || !this.packReady()) return null;
    return this.templates.get(weaponId) ?? null;
  }

  /** The bodies' template for a weapon, or null: no file, or not arrived, and the primitives stand in. */
  lod(weaponId: string): WeaponLodTemplate | null {
    return this.disposed ? null : (this.lods.get(weaponId) ?? null);
  }

  /**
   * Fetch a weapon's LOD. Ten bodies carrying four weapons ask for four files, each once;
   * a weapon without a file resolves at once and the bodies keep the primitives.
   */
  preloadLod(weaponId: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_MESSAGE));
    if (!hasWeaponAsset(weaponId) || this.lods.has(weaponId)) return Promise.resolve();
    const existing = this.lodTasks.get(weaponId);
    if (existing !== undefined) return existing;
    const task = this.loader.loadAsync(weaponLodUrl(weaponId)).then((gltf) => {
      this.adoptLod(weaponId, gltf.scene);
    });
    this.lodTasks.set(weaponId, task);
    this.releaseOnSettle(
      task,
      () => {
        if (this.lodTasks.get(weaponId) === task) this.lodTasks.delete(weaponId);
      },
      `GLB LOD unavailable for "${weaponId}"; the bodies keep the primitives.`,
    );
    return task;
  }

  /** The arms' template (stage 4), or null while it has not arrived: the viewmodel wears the boxes. */
  hands(): THREE.Object3D | null {
    return this.disposed ? null : this.handsScene;
  }

  /**
   * Fetch the arms' file; it rides with the weapons' warm-up, and a failure leaves the boxes. The
   * rig's bones are named in its contract (`ViewmodelHands` reads them), so a file without them
   * is refused here rather than half-posed.
   */
  preloadHands(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_MESSAGE));
    if (this.handsScene !== null) return Promise.resolve();
    if (this.handsTask !== null) return this.handsTask;
    const task = this.loader.loadAsync(weaponAssetUrl(HANDS_ASSET_ID)).then((gltf) => {
      this.adoptHands(gltf.scene);
    });
    this.handsTask = task;
    this.releaseOnSettle(
      task,
      () => {
        if (this.handsTask === task) this.handsTask = null;
      },
      'GLB hands unavailable; the viewmodel keeps the boxes.',
    );
    return task;
  }

  /** The knife's template (stage 3), or null while it has not arrived: `KnifeMesh` builds the boxes. */
  knife(): THREE.Object3D | null {
    return this.disposed ? null : this.knifeScene;
  }

  /** Fetch the knife's file; it rides with the weapons' warm-up and fails to the boxes alone. */
  preloadKnife(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_MESSAGE));
    if (this.knifeScene !== null) return Promise.resolve();
    if (this.knifeTask !== null) return this.knifeTask;
    const task = this.loader.loadAsync(weaponAssetUrl(KNIFE_ASSET_ID)).then((gltf) => {
      this.adoptKnife(gltf.scene);
    });
    this.knifeTask = task;
    this.releaseOnSettle(
      task,
      () => {
        if (this.knifeTask === task) this.knifeTask = null;
      },
      'GLB knife unavailable; the procedural blade stands in.',
    );
    return task;
  }

  /** The shield's template, or null while it has not arrived: `ShieldMesh` builds the slab. */
  shield(): ShieldAssetTemplate | null {
    return this.disposed ? null : this.shieldTemplate;
  }

  /**
   * Fetch the shield's file.
   *
   * Its own loader rather than `preload`'s, for the reason the knife has one: `validateTemplate`
   * holds a file to the firearm contract, and a plate carries none of it. The check here is the
   * shield's own — a root named for it and a `body` — and the two sockets are read if they are
   * there, because a missing one is a hand in the middle of the plate and not a crash.
   */
  preloadShield(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_MESSAGE));
    if (this.shieldTemplate !== null) return Promise.resolve();
    if (this.shieldTask !== null) return this.shieldTask;
    const task = this.loader.loadAsync(weaponAssetUrl(SHIELD_ASSET_ID)).then((gltf) => {
      this.adoptShield(gltf.scene);
    });
    this.shieldTask = task;
    this.releaseOnSettle(
      task,
      () => {
        if (this.shieldTask === task) this.shieldTask = null;
      },
      'GLB shield unavailable; the procedural slab stands in.',
    );
    return task;
  }

  /**
   * A piece of equipment's template, or null: no file (the semtex), or not arrived, and
   * `EquipmentFx` keeps the primitive it has drawn since M5.
   */
  equipment(equipmentId: string): EquipmentAssetTemplate | null {
    if (this.disposed) return null;
    return this.equipment_.get(equipmentId) ?? null;
  }

  /**
   * Fetch one piece of equipment's file.
   *
   * Per id rather than all four at once, for the reason `preloadLod` is per weapon: a match
   * draws the two the player carries and whatever the other side throws, and 2 MB of grenades
   * on a menu that may never see a claymore is 2 MB the loadout's weapons wanted. The
   * loadout's two are warmed with the weapons; the rest arrive when something in the world
   * first asks for one, and the primitive stands in until they do.
   */
  preloadEquipment(equipmentId: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_MESSAGE));
    const assetId = equipmentAssetId(equipmentId);
    if (assetId === null || this.equipment_.has(equipmentId)) return Promise.resolve();
    const existing = this.equipmentTasks.get(equipmentId);
    if (existing !== undefined) return existing;
    const task = this.loader.loadAsync(weaponAssetUrl(assetId)).then((gltf) => {
      this.adoptEquipment(equipmentId, assetId, gltf.scene);
    });
    this.equipmentTasks.set(equipmentId, task);
    this.releaseOnSettle(
      task,
      () => {
        if (this.equipmentTasks.get(equipmentId) === task) this.equipmentTasks.delete(equipmentId);
      },
      `GLB equipment "${equipmentId}" unavailable; the primitive stands in.`,
    );
    return task;
  }

  /** A pack part's template. Never null once `template` has answered for any weapon. */
  part(partId: AttachmentPartId): AttachmentPartTemplate | null {
    if (this.disposed) return null;
    return this.parts.get(partId) ?? null;
  }

  statusFor(weaponId: string): WeaponAssetStatus {
    if (!hasWeaponAsset(weaponId)) return 'none';
    return this.statuses.get(weaponId) ?? 'idle';
  }

  /**
   * Start or join a load. Resolves once the template is ready; rejects if the file fails, after
   * which the next call tries again. A weapon with no file resolves immediately — the caller
   * already has the procedural model and there is nothing to wait for.
   */
  preload(weaponId: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_MESSAGE));
    // `hasWeaponTemplate`, not `hasWeaponAsset`: the shield is in the catalogue and has a
    // file, but it is not a firearm and this loader would refuse it after downloading it.
    if (!hasWeaponTemplate(weaponId) || (this.templates.has(weaponId) && this.packReady())) return Promise.resolve();

    const existing = this.loading.get(weaponId);
    if (existing !== undefined) return existing;

    this.statuses.set(weaponId, 'loading');
    const task = Promise.all([this.fetchWeaponFile(weaponId), this.preloadPack()]).then(() => {
      this.statuses.set(weaponId, 'ready');
      log.info(`GLB weapon "${weaponId}" is ready (${WEAPON_ASSET_VERSION}).`);
    });
    this.loading.set(weaponId, task);
    this.trackWeaponLoad(weaponId, task);
    return task;
  }

  /** Called when the application is torn down, after every viewmodel built from a template is gone. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const template of this.templates.values()) disposeTemplate(template.scene);
    for (const part of this.parts.values()) disposeTemplate(part.scene);
    if (this.knifeScene !== null) disposeTemplate(this.knifeScene);
    this.knifeScene = null;
    if (this.handsScene !== null) disposeTemplate(this.handsScene);
    this.handsScene = null;
    for (const template of this.equipment_.values()) disposeTemplate(template.scene);
    this.equipment_.clear();
    this.equipmentTasks.clear();
    for (const lod of this.lods.values()) disposeTemplate(lod.scene);
    this.lods.clear();
    this.lodTasks.clear();
    this.templates.clear();
    this.parts.clear();
    this.loading.clear();
    this.statuses.clear();
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private packReady(): boolean {
    return ATTACHMENT_PART_IDS.every((id) => this.parts.has(id));
  }

  /** The LOD contract: a root named for the weapon carrying the two points a hand takes it by. */
  private adoptLod(weaponId: string, scene: THREE.Object3D): void {
    this.discardIfDisposed(scene, 'Weapon asset service was disposed while a LOD was loading.');
    const root = scene.getObjectByName(weaponId);
    const grip = root?.getObjectByName('socket_grip');
    const support = root?.getObjectByName('socket_support');
    if (root === undefined || grip === undefined || support === undefined) {
      disposeTemplate(scene);
      throw new Error(`LOD file "${weaponId}" has no root with socket_grip and socket_support.`);
    }
    this.lods.set(weaponId, {
      weaponId,
      scene: root,
      gripAnchor: grip.position.clone(),
      supportAnchor: support.position.clone(),
      muzzleAnchor: root.getObjectByName('socket_muzzle')?.position.clone() ?? null,
    });
    // Drawn in the bodies' hands in the world; compiled for its lights before the first one is.
    void gpuWarmup.adopt(root);
  }

  /** The rig contract: a root named for it carrying all six bones the solver poses. */
  private adoptHands(scene: THREE.Object3D): void {
    this.discardIfDisposed(scene, 'Weapon asset service was disposed while the hands were loading.');
    const root = scene.getObjectByName(HANDS_ASSET_ID);
    const missing = HANDS_BONES.filter((name) => root?.getObjectByName(name) === undefined);
    if (root === undefined || missing.length > 0) {
      disposeTemplate(scene);
      throw new Error(`Hands file has no root named "${HANDS_ASSET_ID}" with the bones ${missing.join(', ')}.`);
    }
    this.handsScene = root;
    // The viewmodel's own scene: the next frame compiles it before drawing it.
    gpuWarmup.requestScene();
    log.info(`GLB hands are ready (${WEAPON_ASSET_VERSION}).`);
  }

  /** The knife's contract: a root and a `body`, and no sockets at all. */
  private adoptKnife(scene: THREE.Object3D): void {
    this.discardIfDisposed(scene, 'Weapon asset service was disposed while the knife was loading.');
    const root = rootWithBody(scene, KNIFE_ASSET_ID, 'Knife file has no root named "knife" with a "body" group.');
    this.knifeScene = root;
    // In the viewmodel and in the bodies' hands: both, before either draws it.
    void gpuWarmup.adopt(root);
    log.info(`GLB knife is ready (${WEAPON_ASSET_VERSION}).`);
  }

  /** The shield's contract: a root and a `body`, with the two hand points read if they are there. */
  private adoptShield(scene: THREE.Object3D): void {
    this.discardIfDisposed(scene, 'Weapon asset service was disposed while the shield was loading.');
    const root = rootWithBody(scene, SHIELD_ASSET_ID, `Shield file has no root named "${SHIELD_ASSET_ID}" with a "body" group.`);
    this.shieldTemplate = { scene: root, sockets: readSockets(root, SHIELD_SOCKET_NODES) };
    void gpuWarmup.adopt(root);
    log.info(`GLB shield is ready (${WEAPON_ASSET_VERSION}).`);
  }

  /** Equipment's contract: the shield's, under the asset id rather than the equipment id. */
  private adoptEquipment(equipmentId: string, assetId: string, scene: THREE.Object3D): void {
    this.discardIfDisposed(scene, 'Weapon asset service was disposed while equipment was loading.');
    const root = rootWithBody(scene, assetId, `Equipment file "${assetId}" has no root named "${assetId}" with a "body" group.`);
    this.equipment_.set(equipmentId, { equipmentId, scene: root, sockets: readSockets(root, EQUIPMENT_SOCKET_NODES) });
    // Thrown, and held by the bodies that throw it, in the world; and in the viewmodel.
    void gpuWarmup.adopt(root);
    log.info(`GLB equipment "${equipmentId}" is ready (${WEAPON_ASSET_VERSION}).`);
  }

  /** The weapon's own file, or nothing to do: a retry after a failed pack must not fetch it twice. */
  private fetchWeaponFile(weaponId: string): Promise<void> {
    if (this.templates.has(weaponId)) return Promise.resolve();
    return this.loader.loadAsync(weaponAssetUrl(weaponId)).then((gltf) => {
      this.adoptWeapon(weaponId, gltf.scene);
    });
  }

  /** The firearm contract, which is the one `validateTemplate` holds a file to. */
  private adoptWeapon(weaponId: string, scene: THREE.Object3D): void {
    this.discardIfDisposed(scene, 'Weapon asset service was disposed while a file was loading.');
    let template: WeaponAssetTemplate;
    try {
      template = validateTemplate(weaponId, scene);
    } catch (error) {
      disposeTemplate(scene);
      throw error;
    }
    this.templates.set(weaponId, template);
    // The viewmodel's file: swapped in on the next frame, which compiles it first.
    gpuWarmup.requestScene();
  }

  /** The four parts, fetched once and shared by every weapon; a failure is retried with the next `preload`. */
  private preloadPack(): Promise<void> {
    if (this.packReady()) return Promise.resolve();
    if (this.packTask !== null) return this.packTask;
    const task = Promise.all(ATTACHMENT_PART_IDS.filter((id) => !this.parts.has(id)).map((partId) => this.fetchPart(partId))).then(
      () => undefined,
    );
    this.packTask = task;
    void task.then(
      () => {
        if (this.packTask === task) this.packTask = null;
      },
      () => {
        if (this.packTask === task) this.packTask = null;
      },
    );
    return task;
  }

  private fetchPart(partId: AttachmentPartId): Promise<void> {
    return this.loader.loadAsync(weaponAssetUrl(partId)).then((gltf) => {
      this.discardIfDisposed(gltf.scene, 'Weapon asset service was disposed while the pack was loading.');
      try {
        this.parts.set(partId, validatePart(partId, gltf.scene));
      } catch (error) {
        disposeTemplate(gltf.scene);
        throw error;
      }
    });
  }

  /**
   * Let a slot go however its load settled, and say once what was lost.
   *
   * The identity check in `release` is what makes a retry safe: a task that has already been
   * replaced must not delete the one that replaced it.
   */
  private releaseOnSettle(task: Promise<void>, release: () => void, failureNote: string): void {
    void task.then(release, (error: unknown) => {
      release();
      log.warn(`${failureNote} ${errorMessage(error)}`);
    });
  }

  /** `preload`'s own version: a weapon that failed also carries a status a shop screen reads. */
  private trackWeaponLoad(weaponId: string, task: Promise<void>): void {
    void task.then(
      () => {
        if (this.loading.get(weaponId) === task) this.loading.delete(weaponId);
      },
      (error: unknown) => {
        if (this.loading.get(weaponId) !== task) return;
        this.loading.delete(weaponId);
        this.statuses.set(weaponId, 'error');
        log.warn(
          `GLB weapon unavailable for "${weaponId}"; the procedural viewmodel stands in until a retry succeeds. ${errorMessage(error)}`,
        );
      },
    );
  }

  /** A file that lands after the teardown is released rather than held, and its task rejects. */
  private discardIfDisposed(scene: THREE.Object3D, refusal: string): void {
    if (!this.disposed) return;
    disposeTemplate(scene);
    throw new Error(refusal);
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** The group nodes of a template's clone, by the contract's names. */
export function groupNodes(root: THREE.Object3D): Record<WeaponGroupNode, THREE.Object3D> {
  const out = {} as Record<WeaponGroupNode, THREE.Object3D>;
  for (const name of WEAPON_GROUP_NODES) {
    const node = root.getObjectByName(name);
    if (node === undefined) throw new Error(`Weapon clone has no "${name}" group; the template was validated with one.`);
    out[name] = node;
  }
  return out;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/** A pack part against its contract: the root named for it, a `part` group, its own sockets. */
function validatePart(partId: AttachmentPartId, scene: THREE.Object3D): AttachmentPartTemplate {
  const root = scene.getObjectByName(partId);
  if (root === undefined) throw new Error(`Attachment file "${partId}" has no root node named "${partId}".`);
  if (root.getObjectByName('part') === undefined) throw new Error(`Attachment file "${partId}" has no "part" group.`);
  const sockets: Partial<Record<'socket_sight' | 'socket_muzzle', THREE.Vector3>> = {};
  for (const name of ATTACHMENT_PART_OWN_SOCKETS[partId]) {
    const socket = root.getObjectByName(name);
    if (socket === undefined) throw new Error(`Attachment file "${partId}" has no "${name}" socket.`);
    sockets[name] = socket.position.clone();
  }
  return { partId, scene: root, sockets };
}

/**
 * The contract, checked once per file: every group and every socket by name, on the root the
 * build named for the weapon. `check:weapons` already refused a file that fails this, so a
 * failure here is a stale deploy or a hand-edited file, and the message says which name.
 */
function validateTemplate(weaponId: string, scene: THREE.Object3D): WeaponAssetTemplate {
  const root = scene.getObjectByName(weaponId);
  if (root === undefined) throw new Error(`Weapon file "${weaponId}" has no root node named "${weaponId}".`);
  for (const name of WEAPON_GROUP_NODES) {
    if (root.getObjectByName(name) === undefined) throw new Error(`Weapon file "${weaponId}" has no "${name}" group.`);
  }
  const sockets = {} as Record<WeaponSocketNode, THREE.Vector3>;
  for (const name of WEAPON_SOCKET_NODES) {
    const socket = root.getObjectByName(name);
    if (socket === undefined) throw new Error(`Weapon file "${weaponId}" has no "${name}" socket.`);
    sockets[name] = socket.position.clone();
  }
  return { weaponId, scene: root, sockets };
}

/**
 * The root the build named, with the `body` group every carried model has — the whole of the
 * contract for the three files that are not firearms.
 *
 * The file's scene is released before the message is thrown: a refused file is half a megabyte
 * that nobody is going to ask for a second time.
 */
function rootWithBody(scene: THREE.Object3D, name: string, refusal: string): THREE.Object3D {
  const root = scene.getObjectByName(name);
  if (root === undefined || root.getObjectByName('body') === undefined) {
    disposeTemplate(scene);
    throw new Error(refusal);
  }
  return root;
}

/** The sockets a file carries, of the names asked for. A missing one is left out, not refused. */
function readSockets<K extends string>(root: THREE.Object3D, names: readonly K[]): Partial<Record<K, THREE.Vector3>> {
  const sockets: Partial<Record<K, THREE.Vector3>> = {};
  for (const name of names) {
    const node = root.getObjectByName(name);
    if (node !== undefined) sockets[name] = node.position.clone();
  }
  return sockets;
}

/** Release what a template owns. Instances share it, so this runs only after they are gone. */
function disposeTemplate(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  root.traverse((node) => {
    collectGpuResources(node, geometries, materials);
  });
  disposeMaterials(materials);
  for (const geometry of geometries) geometry.dispose();
  root.clear();
}

/** What one node of the tree holds, added to the two sets the sweep is filling. */
function collectGpuResources(node: THREE.Object3D, geometries: Set<THREE.BufferGeometry>, materials: Set<THREE.Material>): void {
  const mesh = node as THREE.Mesh;
  if (mesh.geometry instanceof THREE.BufferGeometry) geometries.add(mesh.geometry);
  const material = mesh.material;
  if (Array.isArray(material)) {
    for (const item of material) materials.add(item);
  } else if (material instanceof THREE.Material) {
    materials.add(material);
  }
}

/**
 * Every material, and then every texture any of them held.
 *
 * The textures are gathered as the materials go rather than in a sweep of their own, because a
 * disposed material still answers for its maps and two materials commonly share one texture.
 */
function disposeMaterials(materials: Set<THREE.Material>): void {
  const textures = new Set<THREE.Texture>();
  for (const material of materials) {
    for (const value of Object.values(material as unknown as Record<string, unknown>)) {
      if (value instanceof THREE.Texture) textures.add(value);
    }
    material.dispose();
  }
  for (const texture of textures) texture.dispose();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
//#endregion
