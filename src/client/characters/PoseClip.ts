/**
 * An animation made here rather than bought: a few posed frames, and the computer fills between.
 *
 * Each one is a small JSON file in `poses/`, made on the body animator page (`npm run dev`, then
 * `/probes/body-animator.html`) or by hand; both are the same file. A frame says how far each body
 * part is turned from a **starting pose** — the first frame of a library clip, such as the rifle
 * held ready — in degrees about the part's own three axes. A part a frame does not mention is not
 * turned, so an empty frame is the starting pose itself.
 *
 * Turns rather than finished rotations, for two reasons: a person can read "forearm 40 degrees"
 * and change it, and the same swing can be laid over a kneel by naming another starting pose.
 *
 * This file is the data and the arithmetic. `PoseLayer` puts it on a body.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import type { CharacterAnimationId } from './CharacterCatalog';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** Degrees about the part's own X, Y and Z. */
export type Turn = readonly [number, number, number];

/** How the body gets from this frame to the next one. */
export type PoseEase = (typeof POSE_EASES)[number];

export interface PoseFrame {
  /** Seconds from the start. */
  at: number;
  ease: PoseEase;
  turns: Partial<Record<PosePart, Turn>>;
  /** The hips moved from the starting pose, centimetres: right, up, back. `whole` only. */
  hips?: Turn;
}

export interface PoseClip {
  name: string;
  /** What it is for, in a sentence. Nothing reads it but people. */
  note: string;
  /** The library clip whose first frame is the starting pose. */
  start: CharacterAnimationId;
  /** `upper`: the spine, head and arms, over whatever the legs are doing. `whole`: everything. */
  covers: 'upper' | 'whole';
  /** What the right hand has in it meanwhile. */
  hand: 'weapon' | 'knife' | 'empty';
  loop: boolean;
  seconds: number;
  /** In order of `at`. The first is at 0. */
  frames: PoseFrame[];
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
export const POSE_EASES = ['smooth', 'linear', 'speedUp', 'slowDown', 'hold'] as const;

/** What can be posed. A part is one bone of the Mixamo rig, except the fingers, which close together. */
export const POSE_PARTS = [
  'Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head',
  'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand', 'RightFingers',
  'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand', 'LeftFingers',
  'RightUpLeg', 'RightLeg', 'RightFoot', 'LeftUpLeg', 'LeftLeg', 'LeftFoot',
] as const;
export type PosePart = (typeof POSE_PARTS)[number];

/** Every rig in the catalogue names its bones this way. */
export const BONE_PREFIX = 'mixamorig';
const FINGER = /^(Right|Left)Hand(Index|Middle|Ring|Pinky)[123]$/;
const UPPER = /^(Spine\d*|Neck\d*|Head|(Left|Right)(Shoulder|Arm|ForeArm|Hand\w*))$/;

const EASE: Readonly<Record<PoseEase, (t: number) => number>> = {
  smooth: (t) => t * t * (3 - 2 * t),
  linear: (t) => t,
  speedUp: (t) => t * t,
  slowDown: (t) => 1 - (1 - t) * (1 - t),
  hold: () => 0,
};

const NONE: Turn = [0, 0, 0];
const euler = new THREE.Euler();
const nextTurn = new THREE.Quaternion();
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** The part a bone answers to, or null for one nobody poses. `bone` has no prefix. */
export function partOfBone(bone: string): PosePart | null {
  const finger = FINGER.exec(bone);
  if (finger !== null) return finger[1] === 'Right' ? 'RightFingers' : 'LeftFingers';
  return (POSE_PARTS as readonly string[]).includes(bone) ? (bone as PosePart) : null;
}

/** Whether a clip that covers this much of the body has the say over this bone. */
export function coversBone(covers: PoseClip['covers'], bone: string): boolean {
  return covers === 'whole' || UPPER.test(bone);
}

export function turnToQuaternion(turn: Turn, out: THREE.Quaternion): THREE.Quaternion {
  const rad = THREE.MathUtils.DEG2RAD;
  return out.setFromEuler(euler.set(turn[0] * rad, turn[1] * rad, turn[2] * rad, 'XYZ'));
}

export function quaternionToTurn(q: THREE.Quaternion): Turn {
  euler.setFromQuaternion(q, 'XYZ');
  const deg = (r: number): number => Math.round(r * THREE.MathUtils.RAD2DEG * 10) / 10 + 0;
  return [deg(euler.x), deg(euler.y), deg(euler.z)];
}

/** How far `part` is turned at `time`, written into `out`. */
export function turnAt(clip: PoseClip, part: PosePart, time: number, out: THREE.Quaternion): THREE.Quaternion {
  const { from, to, t } = spanAt(clip, time);
  turnToQuaternion(from.turns[part] ?? NONE, out);
  return t === 0 ? out : out.slerp(turnToQuaternion(to.turns[part] ?? NONE, nextTurn), t);
}

/** How far the hips have moved at `time`, centimetres, written into `out`. */
export function hipsAt(clip: PoseClip, time: number, out: THREE.Vector3): THREE.Vector3 {
  const { from, to, t } = spanAt(clip, time);
  const a = from.hips ?? NONE;
  const b = to.hips ?? NONE;
  return out.set(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
}

/**
 * A file's contents as a clip, or an error that says what is wrong with it.
 *
 * Every pose file is written by a person or a page, so it is read as strangers' data is.
 */
export function readPoseClip(raw: unknown): PoseClip {
  const clip = raw as PoseClip;
  const fail = (why: string): never => {
    throw new Error(`Pose clip "${String((raw as { name?: unknown } | null)?.name)}": ${why}`);
  };
  if (typeof raw !== 'object' || raw === null) return fail('not an object');
  if (!/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(clip.name)) fail('the name must be letters and digits');
  if (!(clip.seconds > 0 && clip.seconds <= 30)) fail('seconds must be between 0 and 30');
  if (clip.covers !== 'upper' && clip.covers !== 'whole') fail('covers must be upper or whole');
  if (!['weapon', 'knife', 'empty'].includes(clip.hand)) fail('hand must be weapon, knife or empty');
  if (!Array.isArray(clip.frames) || clip.frames[0]?.at !== 0) fail('the first frame must be at 0');
  let last = -1;
  for (const frame of clip.frames) {
    if (!(frame.at > last && frame.at <= clip.seconds)) fail(`frame at ${frame.at} is out of order or past the end`);
    last = frame.at;
    if (!POSE_EASES.includes(frame.ease)) fail(`frame at ${frame.at}: no ease "${frame.ease}"`);
    for (const [part, turn] of Object.entries(frame.turns)) {
      if (!(POSE_PARTS as readonly string[]).includes(part)) fail(`frame at ${frame.at}: no body part "${part}"`);
      if (!isTurn(turn)) fail(`frame at ${frame.at}: ${part} needs three numbers`);
    }
    if (frame.hips !== undefined && !isTurn(frame.hips)) fail(`frame at ${frame.at}: hips needs three numbers`);
  }
  return clip;
}

/** The clip as its file: a turn to a line, so a person can find the forearm and change it. */
export function poseClipSource(clip: PoseClip): string {
  const text = JSON.stringify(clip, null, 2);
  return `${text.replace(/\[\s+(-?[\d.e-]+),\s+(-?[\d.e-]+),\s+(-?[\d.e-]+)\s+\]/g, '[$1, $2, $3]')}\n`;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
const span: { from: PoseFrame; to: PoseFrame; t: number } = {
  from: { at: 0, ease: 'smooth', turns: {} },
  to: { at: 0, ease: 'smooth', turns: {} },
  t: 0,
};

/**
 * The two frames `time` falls between and how far along it is, eased. A loop goes from its last
 * frame back to its first; anything else rests on its last.
 */
function spanAt(clip: PoseClip, time: number): typeof span {
  const frames = clip.frames;
  let i = frames.length - 1;
  while (i > 0 && (frames[i] as PoseFrame).at > time) i--;
  const from = frames[i] as PoseFrame;
  const next = frames[i + 1];
  span.from = from;
  span.to = next ?? (clip.loop ? (frames[0] as PoseFrame) : from);
  const until = next?.at ?? clip.seconds;
  const along = until > from.at ? Math.min(1, Math.max(0, (time - from.at) / (until - from.at))) : 0;
  span.t = span.to === from ? 0 : EASE[from.ease](along);
  return span;
}

function isTurn(value: unknown): value is Turn {
  return Array.isArray(value) && value.length === 3 && value.every((n) => Number.isFinite(n));
}
//#endregion
