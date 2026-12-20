/**
 * The shadow under the things that move, once the world's own shadow has been frozen.
 *
 * ## Why these are blobs and not shadows
 *
 * `ShadowBake` freezes one picture of the static world and leaves everything that moves out
 * of it, because three.js clears a shadow map before it draws and gives no hook between the
 * two. So a body, a sentry or a care package has no shadow at all while the map is frozen,
 * and this is what puts one back: a soft oval on the ground, every one of them in a single
 * `InstancedMesh` and therefore a single draw call, against the 366 the real pass cost.
 *
 * A blob is not a silhouette, and at the resolution the real pass had it very nearly was one
 * anyway: a 170 m shadow camera over a 2048-texel map is 8.3 cm a texel, so a man's 50 cm
 * body was six texels across and already read as a smudge. What is lost is the shape of the
 * arms and the gun; what is kept is the only thing a shadow is really doing at that size,
 * which is telling the eye where the feet are.
 *
 * ## The sun decides the direction, and the body never does
 *
 * Every blob in the field is pushed the same way and stretched along the same line, both read
 * from the baked light: a sun 70 degrees up throws a standing body's shadow about 0.6 m
 * downsun and makes it that much longer than it is wide. One quaternion and one offset vector
 * are computed in `setSun` and reused by every instance, so a blob costs two multiplies and a
 * matrix write.
 *
 * It does **not** turn with the body. A shadow's direction comes from where the sun is, not
 * from where the player is looking, and an oval that swung round as the player turned would
 * read as a sticker on the floor rather than as light.
 *
 * ## What the caller does not have to know
 *
 * `add` takes the feet and the field finds the floor itself, by the same spatial-hash
 * raycaster gameplay uses. That is one short ray per subject per frame — about ten of them,
 * next to the seventy a single bot's perception already casts — and it is what makes a blob
 * land on the step, the slope or the roof the subject is actually standing on instead of on
 * y = 0. A subject with no floor within reach, which is a body over a hole in the map or far
 * too high to matter, gets no blob at all.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { MAX_PLAYERS } from '../../shared/net/Protocol';
import type { CollisionWorld } from '../../shared/world/CollisionWorld';
import { makeRayHit } from '../../shared/world/Geometry';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/**
 * What a renderer is handed when the field wants this frame's subjects.
 *
 * An interface rather than the class, so `BotRenderer` and `StreakRenderer` depend on one
 * method and not on the geometry, the shader or the pool behind it — and so a test can count
 * what they offer without building a GPU resource.
 */
export interface ContactSink {
  /**
   * `x`/`z` where the subject stands, `feetY` the bottom of it, `radius` its half-width on
   * the ground and `height` how tall it is. All metres. The floor is the field's problem.
   */
  add(x: number, feetY: number, z: number, radius: number, height: number): void;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * Slots in the field — **derived**, so a bigger lobby moves it without anybody remembering to.
 *
 * `MAX_PLAYERS` bodies, and the same again twice over for the streak objects they can have on
 * the ground at one time: a sentry and a care package each is the ceiling the economy allows,
 * and both are far rarer than that in practice. Costs nothing to be generous — the field is
 * one `InstancedMesh`, so a spare slot is a hidden matrix and 64 bytes, not a draw call.
 */
const CAPACITY = MAX_PLAYERS * 3;

/** Lift off the floor, metres. Backed up by a polygon offset in the material. */
const SURFACE_LIFT = 0.01;

/** How far below the feet a floor is still looked for, metres. A body higher than this gets none. */
const FLOOR_REACH = 8;

/** The gap, in metres, at which a blob has faded out completely. */
const FADE_HEIGHT = 3;

/** How much wider a blob grows for every metre its subject is off the floor. */
const SPREAD_PER_METRE = 0.35;

/** The darkest a blob's centre ever gets. Not 1: a shadow is not a hole. */
const DARKNESS = 0.55;

const VERTEX_SHADER = /* glsl */ `
attribute float aStrength;
varying vec2 vUv;
varying float vStrength;
void main() {
  vUv = uv;
  vStrength = aStrength;
  gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform float uDarkness;
varying vec2 vUv;
varying float vStrength;
void main() {
  // Radial, and squared so the core is dark and the rim goes away gently rather than
  // ending on a visible circle.
  float d = length(vUv - 0.5) * 2.0;
  // Ascending edges, and then inverted. GLSL leaves smoothstep undefined when edge0 is the
  // larger of the two, and the driver this was written on answers zero for all of it: a
  // blob that is perfectly transparent, drawn every frame, and impossible to see.
  float a = 1.0 - smoothstep(0.25, 1.0, d);
  gl_FragColor = vec4(0.0, 0.0, 0.0, a * a * vStrength * uDarkness);
}
`;
//#endregion

// ================================== CLASS ContactShadowField ================================== \\
//#region Class ContactShadowField
export class ContactShadowField {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  /** The whole field, as one object. The owner adds it to the scene. */
  readonly mesh: THREE.InstancedMesh;

  private readonly strengths: THREE.InstancedBufferAttribute;
  private readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.PlaneGeometry;

  private world: CollisionWorld | null = null;
  private used = 0;
  private dropped = 0;
  private lastDropped = 0;

  /** The sun's push, per metre of the subject's height. Zero until `setSun`. */
  private pushX = 0;
  private pushZ = 0;
  /** How much longer than wide a blob is, along the sun's azimuth. */
  private stretch = 1;

  private readonly hit = makeRayHit();
  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly scale = new THREE.Vector3();
  /** The one rotation every blob shares: the sun's azimuth, about Y. */
  private readonly facing = new THREE.Quaternion();
  private readonly hidden = new THREE.Matrix4().makeScale(0, 0, 0);
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor() {
    // Flat on the floor in the geometry rather than in every instance matrix, so the
    // per-instance rotation is the sun's azimuth alone and is the same quaternion every time.
    this.geometry = new THREE.PlaneGeometry(1, 1);
    this.geometry.rotateX(-Math.PI / 2);

    this.strengths = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY), 1);
    this.strengths.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('aStrength', this.strengths);

    this.material = new THREE.ShaderMaterial({
      uniforms: { uDarkness: { value: DARKNESS } },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });

    const mesh = new THREE.InstancedMesh(this.geometry, this.material, CAPACITY);
    mesh.name = 'fx:contact-shadows';
    // One sphere around every instance would span the map, so culling it is a coin toss that
    // sometimes loses the whole field. `DecalField` says the same of itself.
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < CAPACITY; i++) mesh.setMatrixAt(i, this.hidden);
    mesh.instanceMatrix.needsUpdate = true;
    this.mesh = mesh;
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** Blobs placed on the last committed frame. */
  get live(): number {
    return this.used;
  }

  /** Subjects the last committed frame had no slot for. Anything but zero is a capacity bug. */
  get overflowed(): number {
    return this.lastDropped;
  }

  get capacity(): number {
    return CAPACITY;
  }

  /**
   * Point the field at the sun, by the direction the light **travels**.
   *
   * A sun straight overhead pushes nothing and stretches nothing; a low one pushes a long way
   * and stretches a lot. The elevation is clamped before it is divided by, because a sun on
   * the horizon would otherwise throw every blob to the far side of the map.
   */
  setSun(dx: number, dy: number, dz: number): void {
    const flat = Math.hypot(dx, dz);
    if (flat < 1e-6 || dy >= 0) {
      this.pushX = 0;
      this.pushZ = 0;
      this.stretch = 1;
      this.facing.identity();
      return;
    }
    const elevation = Math.atan2(-dy, flat);
    const run = 1 / Math.tan(Math.max(elevation, MIN_ELEVATION));
    this.pushX = (dx / flat) * run;
    this.pushZ = (dz / flat) * run;
    this.stretch = Math.min(MAX_STRETCH, 1 / Math.sin(Math.max(elevation, MIN_ELEVATION)));
    this.facing.setFromAxisAngle(UP, -Math.atan2(dz, dx));
  }

  /** Open a frame. Every blob wanted on it must be `add`ed before `commit`. */
  begin(world: CollisionWorld): void {
    this.world = world;
    this.used = 0;
    this.dropped = 0;
  }

  /**
   * One subject: `x`/`z` where it stands, `feetY` the bottom of it, `radius` its half-width
   * on the ground and `height` how tall it is, both in metres.
   *
   * Silently does nothing when the field is closed, full, or the subject has no floor under
   * it within `FLOOR_REACH`. A full field is counted and readable; the other two are not
   * faults.
   */
  add(x: number, feetY: number, z: number, radius: number, height: number): void {
    const world = this.world;
    if (world === null) return;
    if (this.used >= CAPACITY) {
      this.dropped++;
      return;
    }
    // From just above the feet, so a subject standing exactly on the floor does not start the
    // ray inside it and miss.
    const from = feetY + FLOOR_REACH * 0.25;
    if (!world.raycast(x, from, z, 0, -1, 0, FLOOR_REACH, this.hit)) return;
    const floorY = from - this.hit.t;
    const gap = Math.max(0, feetY - floorY);
    if (gap >= FADE_HEIGHT) return;

    const strength = 1 - gap / FADE_HEIGHT;
    const spread = 1 + gap * SPREAD_PER_METRE;
    // The push is the sun's run over the subject's middle, which is what a solid body's
    // shadow is centred on. A subject off the floor is that much further downsun again.
    const lift = height * 0.5 + gap;
    const index = this.used++;
    this.position.set(x + this.pushX * lift, floorY + SURFACE_LIFT, z + this.pushZ * lift);
    this.scale.set(radius * 2 * spread * this.stretch, 1, radius * 2 * spread);
    this.matrix.compose(this.position, this.facing, this.scale);
    this.mesh.setMatrixAt(index, this.matrix);
    this.strengths.setX(index, strength);
  }

  /** Close the frame: hide the slots nobody claimed and hand both buffers to the GPU. */
  commit(): void {
    for (let i = this.used; i < CAPACITY; i++) this.mesh.setMatrixAt(i, this.hidden);
    this.mesh.count = CAPACITY;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.strengths.needsUpdate = true;
    this.lastDropped = this.dropped;
    this.world = null;
  }

  /** Put every blob away without drawing a frame. For leaving a match, and for `realtime`. */
  clear(): void {
    if (this.used === 0 && this.lastDropped === 0) return;
    this.used = 0;
    this.dropped = 0;
    this.lastDropped = 0;
    for (let i = 0; i < CAPACITY; i++) this.mesh.setMatrixAt(i, this.hidden);
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
  //#endregion
}
//#endregion

// ===================================== DERIVED CONSTANTS ====================================== \\
//#region Derived Constants
/**
 * The lowest sun the arithmetic will believe, in radians (10 degrees).
 *
 * `1 / tan` and `1 / sin` both run away near the horizon, and a map that *did* have a sunset
 * sun would otherwise get blobs thrown tens of metres from the thing casting them. No shipped
 * map is anywhere near this — Crownstone's sun is 70 degrees up — so the clamp is a guard on
 * a map that does not exist yet rather than a thing the player will ever see working.
 */
const MIN_ELEVATION = (10 * Math.PI) / 180;

/** The longest a blob may be relative to its width. Pairs with `MIN_ELEVATION`. */
const MAX_STRETCH = 1 / Math.sin(MIN_ELEVATION);

const UP = new THREE.Vector3(0, 1, 0);
//#endregion
