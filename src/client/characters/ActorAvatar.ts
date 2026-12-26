// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import type { ActorAnimationInput } from '../../shared/ai/BotVisualState';
import type { WeaponClass } from '../../shared/weapons/WeaponDefs';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/**
 * Semantic landmarks used by the client-only world identification layer.
 *
 * The head is a **point** (the nameplate hangs off it). A shoulder is a **frame** (M13 C3): a
 * pad that lies flush on a sleeve needs a position *and* an orientation, so the shoulders are
 * answered by `getIndicatorFrame`, and `getIndicatorAnchor` returns false for them. The knee
 * anchors went with the emissive spheres they placed.
 */
export type ActorIndicatorAnchor = 'head' | 'leftShoulder' | 'rightShoulder';

export type ActorIndicatorFrameAnchor = (typeof INDICATOR_FRAME_ANCHORS)[number];

/**
 * A third-person weapon, ready to be put in a hand.
 *
 * Built by the weapon module and handed over whole, so an avatar never resolves anything by
 * weapon id itself: the geometry, the material and the two grip points arrive together and
 * cannot disagree about which weapon they describe. Both anchors are in the geometry's own
 * space, with the model scale already baked in — the same space the vertices are in.
 */
export interface HeldWeaponAsset {
  readonly weaponId: string;
  /**
   * The weapon's class, for the one presentation decision that turns on it: a sidearm is drawn
   * standing and kneeling in its own clips (M13 decision 11), and the crouched one needs its own
   * hitbox layout because it is a half-squat 10.9 cm above the kneel.
   *
   * It rides on the asset rather than being looked up in the avatar because the avatar is handed
   * a weapon and never an id — `BotRenderer.heldWeapon` is the one place that already depends on
   * both the weapon table and the avatar contract, and joining them twice is how the two answers
   * start to disagree. Null for an id with no definition, which is what a killstreak's weapon is.
   */
  readonly weaponClass: WeaponClass | null;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.Material;
  /**
   * The weapon's own file for the bodies (M19, stage 3), cloned in place of the geometry and
   * the material when present: a rifle from its LOD wears its own materials, and the
   * primitives' single gunmetal is the fallback it stands beside.
   */
  readonly template: THREE.Object3D | null;
  /** The trigger grip. This is the point that sits at the hand socket. */
  readonly gripAnchor: THREE.Vector3;
  /** The support palm. This is where the other hand is pulled to. */
  readonly supportAnchor: THREE.Vector3;
  /** Where a round leaves it. */
  readonly muzzleAnchor: THREE.Vector3;
  /** A plate on the other arm, its middle at the origin and its face to -Z. Absent for every weapon but one. */
  readonly shield?: THREE.Object3D;
}

/**
 * A grenade, ready to be put in a hand (2026-09-28): the equipment's own file and the point on it
 * the hand closes around, in the file's space — the same pairing `HeldWeaponAsset` makes of a
 * weapon and its trigger grip, so an avatar hangs one exactly as it hangs the other.
 */
export interface HeldEquipmentAsset {
  readonly equipmentId: string;
  readonly template: THREE.Object3D;
  /** `socket_grip`: the point that sits at the hand socket. */
  readonly gripAnchor: THREE.Vector3;
}

/**
 * The narrow scene-object contract consumed by `BotRenderer`.
 *
 * `BotMesh` implements it as the procedural fallback; `CharacterAvatar` implements it for a
 * skinned GLB.  The roster reconciler therefore never cares how a body was constructed.
 */
export interface ActorAvatar {
  readonly group: THREE.Group;
  readonly isDying: boolean;

  /**
   * Put this in the body's hands, or empty them. Idempotent for an unchanged weapon id. `swap` lets
   * a body that already holds another one be seen changing them.
   */
  setWeapon(weapon: HeldWeaponAsset | null, swap?: boolean): void;
  /** The knife this body swings, or null while its file has not arrived. Idempotent. */
  setKnife(template: THREE.Object3D | null): void;
  /** This body is planting or defusing. Idempotent. */
  setWorking(on: boolean): void;
  /**
   * The hand off the weapon for a throw (2026-09-28). `weaponAway` takes the weapon out of the
   * hand for the whole of it — draw, cook, swing and the follow-through after — and `grenade` is
   * drawn in that hand from the draw to the release. The weapon keeps its place in `setWeapon`;
   * this only hides it, so a throw that ends gives back the very object it took. Idempotent.
   */
  setThrow(weaponAway: boolean, grenade: HeldEquipmentAsset | null): void;
  setVisible(on: boolean): void;
  /**
   * Which life this body is on (M13 Phase D): the entity and its replicated spawn serial.
   * A skinned body deals the variants of its locomotion slots from the pair, so every client
   * draws the same variant for the same life and a respawn re-deals it; the procedural body
   * has no variants and ignores it. Called when the avatar is made and whenever the spawn
   * serial moves.
   */
  setLife(entityId: number, spawnSerial: number): void;
  /**
   * Write an animated, world-space landmark to `target`.
   *
   * The renderer owns the viewer-relative IFF policy. Avatars expose only geometry landmarks,
   * which keeps a future skin free to use a different skeleton without teaching the renderer
   * about its bone names.
   */
  getIndicatorAnchor(anchor: ActorIndicatorAnchor, target: THREE.Vector3): boolean;
  /**
   * Write an animated, world-space **frame** — where a pad sits and which way it faces — for
   * one of the frame anchors. The convention is the pad's: local +Z is the outward normal of
   * the surface, +X runs along the limb toward its far end, +Y across it. `CharacterSkin`
   * answers from a calibrated node under the upper-arm bone (`CharacterIndicatorProfile`);
   * `BotMesh` from the outer face of its arm box. The renderer still learns no bone names.
   */
  getIndicatorFrame(anchor: ActorIndicatorFrameAnchor, position: THREE.Vector3, quaternion: THREE.Quaternion): boolean;
  /** Write where the drawn weapon's muzzle is in the world. False while no weapon is in the hand. */
  getMuzzle(position: THREE.Vector3): boolean;
  /**
   * Throw this body's animation state away and stand it up (#87).
   *
   * Called on the two edges where whatever pose the avatar is holding may be a guess made from
   * events this client never saw: a **new life**, and a body **coming back into view** after
   * being dormant. A skinned body clears every latch and clip; the procedural body has no
   * animation state and ignores it. The next frame's `setLocomotion` restates the facts.
   */
  resetAnimation(): void;
  beginDeath(dx: number, dz: number, variant: number, animation: ActorAnimationInput): void;
  endDeath(): void;
  flinch(dx: number, dz: number): void;
  /** Apply one authoritative render pose and advance local-only visual effects. */
  update(
    animation: ActorAnimationInput,
    x: number,
    y: number,
    z: number,
    yaw: number,
    heightScale: number,
    dt: number,
    camera?: THREE.Camera,
  ): void;
  dispose(): void;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The anchors that are frames rather than points. */
export const INDICATOR_FRAME_ANCHORS = ['leftShoulder', 'rightShoulder'] as const satisfies readonly ActorIndicatorAnchor[];

/**
 * How far a held weapon may reach behind the hand, metres (M19, playtest 3). A body holds a
 * weapon by its trigger grip, and a bullpup's grip is far forward — the Tavor's stock reached
 * half a metre behind the hand, through the shoulder and out the back. Past this a weapon is
 * carried forward by the excess: the hand sits a little behind the grip and the stock stops at
 * the shoulder, which is the better of the two lies. 30 cm left every rifle's stock in the
 * shoulder (playtest 4) and 22 still buried the butt in it (playtest 5); at 18 the butt clears
 * the shoulder on every rifle in the arsenal.
 */
export const STOCK_BEHIND_HAND_MAX = 0.18;

const stockBox = new THREE.Box3();
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * The forward shift that keeps `weapon`'s stock at the shoulder: zero for most weapons, the
 * excess over `STOCK_BEHIND_HAND_MAX` for a bullpup. Measured on the object at identity, in
 * weapon space, where +Z is the stock's way.
 */
export function stockShift(weapon: THREE.Object3D, gripAnchor: THREE.Vector3): number {
  stockBox.setFromObject(weapon);
  if (stockBox.isEmpty()) return 0;
  return Math.max(0, stockBox.max.z - gripAnchor.z - STOCK_BEHIND_HAND_MAX);
}
//#endregion
