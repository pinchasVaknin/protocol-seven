// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import type { ActorAnimationInput } from '../../shared/ai/BotVisualState';
import type { CharacterAssetBundle } from './CharacterAssetRepository';
import { CharacterAnimator } from './CharacterAnimator';
import { CharacterSkin } from './CharacterSkin';
import type {
  ActorAvatar,
  ActorIndicatorAnchor,
  ActorIndicatorFrameAnchor,
  HeldEquipmentAsset,
  HeldWeaponAsset,
} from './ActorAvatar';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const FLINCH_SECONDS = 0.18;
const FLINCH_ANGLE = 0.075;

const UP = new THREE.Vector3(0, 1, 0);

/**
 * Metres per second a drawn body is allowed to have moved between two frames.
 *
 * Above the fastest thing the simulation can do — a tactical sprint is 8.2 m/s and a slide peaks
 * under it — with room for a frame that arrives late. See `measurePlanarSpeed`.
 */
const MAX_PLAUSIBLE_SPEED = 12;

/** Metres from the left hand to the middle of the shield it carries: the plate is in front of the arm. */
const SHIELD_FROM_HAND = new THREE.Vector3(0.02, 0.02, -0.1);
//#endregion

// =================================== CLASS CharacterAvatar ==================================== \\
//#region Class CharacterAvatar
/**
 * A live GLB-backed actor presentation.
 *
 * The outer `group` is placed only from an authoritative render pose. The mixer animates the
 * cloned skeleton beneath it, so imported root motion can never move either the scene actor or
 * its gameplay hitbox.
 */
export class CharacterAvatar implements ActorAvatar {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly group = new THREE.Group();

  private readonly skin: CharacterSkin;
  private readonly animator: CharacterAnimator;
  private readonly axis = new THREE.Vector3();
  private readonly flinchQuat = new THREE.Quaternion();
  private flinchTime = 0;
  private flinchX = 0;
  private flinchZ = 1;
  private lastX = 0;
  private lastZ = 0;
  private seeded = false;
  /** The last speed that was a measurement rather than a relocation. See `measurePlanarSpeed`. */
  private lastSpeed = 0;
  private armed = false;
  /** Whether the body is holding a sidearm, which has locomotion clips of its own. */
  private pistol = false;
  /** What the body was last told to hold, and what is drawn: a swap holds the second back. */
  private wanted: HeldWeaponAsset | null = null;
  private drawn: HeldWeaponAsset | null = null;
  private shield: THREE.Object3D | null = null;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(instance: THREE.Object3D, assets: CharacterAssetBundle) {
    this.group.name = `character:${assets.definition.id}`;
    this.skin = new CharacterSkin(instance, assets.definition.rig);
    this.animator = new CharacterAnimator(this.skin.root, assets.definition, assets.clips);
    this.group.add(this.skin.root);
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  get isDying(): boolean {
    return this.animator.isDying;
  }

  setWeapon(weapon: HeldWeaponAsset | null, swap = false): void {
    const before = this.wanted;
    if (weapon === before) return;
    this.wanted = weapon;
    // Not on the first frame of a life: a body that has just appeared was not holding the last one.
    const another = weapon !== null && before !== null && weapon.weaponId !== before.weaponId;
    if (swap && another && this.seeded && !this.isDying) this.animator.beginSwap();
    if (weapon === null || !this.animator.lowering) this.drawWanted();
  }

  setKnife(template: THREE.Object3D | null): void {
    this.skin.setKnife(template);
  }

  setWorking(on: boolean): void {
    this.animator.setWorking(on);
  }

  setThrow(weaponAway: boolean, grenade: HeldEquipmentAsset | null): void {
    this.skin.setThrow(weaponAway, grenade);
  }

  setVisible(on: boolean): void {
    this.group.visible = on;
  }

  setLife(entityId: number, spawnSerial: number): void {
    this.animator.setLife(entityId, spawnSerial);
  }

  getIndicatorAnchor(anchor: ActorIndicatorAnchor, target: THREE.Vector3): boolean {
    return this.skin.getIndicatorAnchor(anchor, target);
  }

  getIndicatorFrame(
    anchor: ActorIndicatorFrameAnchor,
    position: THREE.Vector3,
    quaternion: THREE.Quaternion,
  ): boolean {
    return this.skin.getIndicatorFrame(anchor, position, quaternion);
  }

  getMuzzle(position: THREE.Vector3): boolean {
    return this.group.visible && this.skin.getMuzzle(position);
  }

  beginDeath(dx: number, dz: number, variant: number, animation: ActorAnimationInput): void {
    // The posture picks the slot and the replicated `variant` picks the clip within it (M13
    // Phase D), so the fall a body takes is the same on every client. The direction only the
    // procedural body uses: a skinned fall is authored.
    void dx;
    void dz;
    this.flinchTime = 0;
    this.animator.beginDeath(animation, variant);
  }

  endDeath(): void {
    this.flinchTime = 0;
    this.seeded = false;
    this.animator.endDeath();
  }

  resetAnimation(): void {
    this.flinchTime = 0;
    // A new life, or a body that has just walked back into view, is a cut and not a stride:
    // the next position delta must start a fresh integration (see `endDeath`).
    this.seeded = false;
    this.animator.resetToStand();
  }

  flinch(dx: number, dz: number): void {
    if (this.isDying) return;
    const length = Math.hypot(dx, dz);
    this.flinchX = length > 1e-4 ? dx / length : 0;
    this.flinchZ = length > 1e-4 ? dz / length : 1;
    this.flinchTime = FLINCH_SECONDS;
  }

  update(
    animation: ActorAnimationInput,
    x: number,
    y: number,
    z: number,
    yaw: number,
    heightScale: number,
    dt: number,
    camera?: THREE.Camera,
  ): void {
    const planarSpeed = this.measurePlanarSpeed(x, z, dt);
    this.animator.setLocomotion(animation, planarSpeed, this.armed, this.pistol, dt);
    if (!this.animator.lowering) this.drawWanted();
    this.skin.setHolding(this.animator.holding);
    this.animator.update(dt);

    this.group.position.set(x, y, z);
    this.group.quaternion.setFromAxisAngle(UP, yaw);
    // A crouch/slide is selected as an authored pose. Applying the old capsule compression as
    // well would double-compress a skinned crouch. `heightScale` stays in this interface for
    // the procedural fallback and for future rigs whose manifest deliberately opts into it.
    void heightScale;
    this.group.scale.set(1, 1, 1);

    if (this.flinchTime > 0 && !this.isDying) {
      this.flinchTime = Math.max(0, this.flinchTime - Math.max(0, dt));
      const t = this.flinchTime / FLINCH_SECONDS;
      const angle = Math.sin(t * Math.PI) * FLINCH_ANGLE;
      this.axis.set(this.flinchZ, 0, -this.flinchX).normalize();
      this.flinchQuat.setFromAxisAngle(this.axis, angle);
      this.group.quaternion.premultiply(this.flinchQuat);
    }

    // Let the mixer establish the authored pose first, then make only the support arm meet its
    // weapon-local target. Distant bodies (>18m) skip the per-frame support-hand IK solve.
    if (this.animator.supportsWeaponSupportGrip) {
      const distSq = camera !== undefined ? this.group.position.distanceToSquared(camera.position) : 0;
      this.skin.solveSupportHand(distSq);
    }
    this.placeShield();
  }

  dispose(): void {
    this.animator.dispose();
    this.skin.dispose();
    this.group.removeFromParent();
    this.group.clear();
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /** The weapon the body was told to hold, into its hands. */
  private drawWanted(): void {
    const weapon = this.wanted;
    if (weapon === this.drawn) return;
    this.drawn = weapon;
    this.skin.setWeapon(weapon);
    this.armed = weapon !== null;
    this.pistol = weapon?.weaponClass === 'PISTOL';
    this.shield?.removeFromParent();
    this.shield = weapon?.shield?.clone(true) ?? null;
    if (this.shield !== null) this.group.add(this.shield);
    this.animator.setShielded(this.shield !== null);
  }

  /** The plate goes where the arm goes and stays upright, facing the way the body faces. */
  private placeShield(): void {
    if (this.shield === null) return;
    this.group.updateWorldMatrix(true, true);
    this.skin.getLeftHand(this.shield.position);
    this.group.worldToLocal(this.shield.position).add(SHIELD_FROM_HAND);
  }

  private measurePlanarSpeed(x: number, z: number, dt: number): number {
    if (!this.seeded) {
      this.lastX = x;
      this.lastZ = z;
      this.seeded = true;
      return 0;
    }
    const distance = Math.hypot(x - this.lastX, z - this.lastZ);
    this.lastX = x;
    this.lastZ = z;
    if (dt <= 1e-5) return this.lastSpeed;
    const measured = distance / dt;
    /**
     * A body cannot move this fast, so this is not a body moving.
     *
     * The frame a body is *relocated* — a respawn, a round reset, a client adopting a snapshot
     * after a stall — the distance between where it was drawn and where it is drawn next is the
     * width of the map, and dividing it by a frame is a speed. Sampled over a networked match,
     * two of the nine bodies produced 1,853 m/s and 2,579 m/s on exactly such a frame, and every
     * one of them names a run loop for as long as the reading lasts.
     *
     * Held rather than zeroed: the reading is missing, not zero, and a body that was walking
     * before it was moved is usually walking after.
     */
    if (measured > MAX_PLAUSIBLE_SPEED) return this.lastSpeed;
    this.lastSpeed = measured;
    return measured;
  }
  //#endregion
}
//#endregion
