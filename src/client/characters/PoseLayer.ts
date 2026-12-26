/**
 * Lays a pose clip over a body, after the mixer and in the way `ThrowLayer` does.
 *
 * It writes rotations on bones the mixer has already posed, slerping from the mixer's answer by
 * its own weight, so it fades in and out over whatever the legs are doing. The body animator page
 * draws through this same class, so what is seen there is what a match draws.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import type { CharacterAnimationId } from './CharacterCatalog';
import { BONE_PREFIX, coversBone, hipsAt, partOfBone, turnAt, type PoseClip, type PosePart } from './PoseClip';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** One bone of a starting pose: where the library clip's first frame has it. */
interface PosedBone {
  readonly bone: THREE.Object3D;
  /** Its name without the rig's prefix. */
  readonly name: string;
  readonly part: PosePart | null;
  readonly rotation: THREE.Quaternion;
}

/** A library clip's first frame, on this skeleton. */
export interface StartingPose {
  readonly bones: readonly PosedBone[];
  readonly hips: THREE.Object3D | null;
  readonly hipsPosition: THREE.Vector3;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const FADE_IN_SECONDS = 0.07;
const FADE_OUT_SECONDS = 0.16;
/** From one starting pose to another, when the body crouches or stands up under a clip. */
const RESTART_SECONDS = 0.15;

const scratch = new THREE.Quaternion();
const moved = new THREE.Vector3();
//#endregion

// ====================================== CLASS PoseLayer ======================================= \\
//#region Class PoseLayer
export class PoseLayer {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly starts = new Map<CharacterAnimationId, StartingPose | null>();
  private clip: PoseClip | null = null;
  private start: CharacterAnimationId = 'idleWeaponReady';
  /** The starting pose being left, and how far the new one has taken over. */
  private oldStart: CharacterAnimationId = 'idleWeaponReady';
  private startT = 1;
  private time = 0;
  /** Clip seconds per second, so a clip can be fitted to what it depicts. */
  private rate = 1;
  private weight = 0;
  private leaving = false;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(
    private readonly root: THREE.Object3D,
    private readonly library: ReadonlyMap<CharacterAnimationId, readonly THREE.AnimationClip[]>,
    /** Bone units in a centimetre: 1 on the Mixamo skins, 10 on Apex. */
    private readonly unitScale = 1,
  ) {}
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** The clip on the body, until it starts to leave. */
  get playing(): PoseClip | null {
    return this.leaving ? null : this.clip;
  }

  /** How far through the clip is, 0..1. */
  get progress(): number {
    return this.clip === null ? 0 : this.time / this.clip.seconds;
  }

  /** Start from the first frame. `seconds` fits it to the act; `start` lays it over another pose. */
  play(clip: PoseClip, seconds = clip.seconds, start = clip.start): void {
    this.clip = clip;
    this.start = start;
    this.startT = 1;
    this.time = 0;
    this.rate = clip.seconds / Math.max(1e-3, seconds);
    this.leaving = false;
  }

  /** The body crouched or stood up meanwhile: carry on, over the other starting pose. */
  over(start: CharacterAnimationId): void {
    if (start === this.start) return;
    this.oldStart = this.start;
    this.start = start;
    this.startT = 0;
  }

  /** Give the body back, from wherever the clip is. */
  release(): void {
    this.leaving = true;
  }

  /** Off the body at once: a death or a new life. */
  reset(): void {
    this.clip = null;
    this.weight = 0;
    this.leaving = false;
  }

  step(dt: number): void {
    const clip = this.clip;
    if (clip === null) return;
    const step = Math.max(0, dt);
    this.time += step * this.rate;
    this.startT = Math.min(1, this.startT + step / RESTART_SECONDS);
    if (clip.loop) {
      this.time %= clip.seconds;
    } else if (this.time >= clip.seconds) {
      this.time = clip.seconds;
      this.leaving = true;
    }
    this.weight = this.leaving
      ? Math.max(0, this.weight - step / FADE_OUT_SECONDS)
      : Math.min(1, this.weight + step / FADE_IN_SECONDS);
    if (this.leaving && this.weight === 0) this.reset();
  }

  /** Write the pose over the mixer's. Called after `mixer.update`. */
  apply(): void {
    if (this.clip === null) return;
    if (this.startT < 1) this.pose(this.clip, this.time, this.weight, this.oldStart);
    this.pose(this.clip, this.time, this.weight * this.startT, this.start);
  }

  /** Put the body in one moment of a clip. The page scrubs with this; `apply` is it, played. */
  pose(clip: PoseClip, time: number, weight = 1, start = clip.start): void {
    const from = this.startingPose(start);
    if (from === null || weight <= 0) return;
    for (const { bone, name, part, rotation } of from.bones) {
      if (!coversBone(clip.covers, name)) continue;
      scratch.identity();
      if (part !== null) turnAt(clip, part, time, scratch);
      bone.quaternion.slerp(scratch.premultiply(rotation), weight);
    }
    if (clip.covers !== 'whole' || from.hips === null) return;
    hipsAt(clip, time, moved).multiplyScalar(this.unitScale).add(from.hipsPosition);
    from.hips.position.lerp(moved, weight);
  }

  /** Null when the library has no such clip. */
  startingPose(id: CharacterAnimationId): StartingPose | null {
    const known = this.starts.get(id);
    if (known !== undefined) return known;
    const source = this.library.get(id)?.[0];
    const built = source === undefined ? null : firstFrame(this.root, source);
    this.starts.set(id, built);
    return built;
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** One moment of a library clip as a pose on this skeleton. */
export function firstFrame(root: THREE.Object3D, clip: THREE.AnimationClip, time = 0): StartingPose {
  const bones: PosedBone[] = [];
  const hipsPosition = new THREE.Vector3();
  let hips: THREE.Object3D | null = null;
  for (const track of clip.tracks) {
    const { nodeName, propertyName } = THREE.PropertyBinding.parseTrackName(track.name);
    const bone = root.getObjectByName(nodeName);
    if (bone === undefined) continue;
    const name = nodeName.startsWith(BONE_PREFIX) ? nodeName.slice(BONE_PREFIX.length) : nodeName;
    if (propertyName === 'quaternion') {
      const at = new THREE.QuaternionLinearInterpolant(track.times, track.values, 4, new Float32Array(4));
      const v = at.evaluate(time) as Float32Array;
      const rotation = new THREE.Quaternion(v[0], v[1], v[2], v[3]);
      bones.push({ bone, name, part: partOfBone(name), rotation });
    } else if (propertyName === 'position' && name === 'Hips') {
      const at = new THREE.LinearInterpolant(track.times, track.values, 3, new Float32Array(3));
      const v = at.evaluate(time) as Float32Array;
      hips = bone;
      hipsPosition.set(v[0]!, v[1]!, v[2]!);
    }
  }
  return { bones, hips, hipsPosition };
}
//#endregion
