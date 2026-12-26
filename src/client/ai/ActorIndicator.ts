/**
 * The enemy tell is two shoulder pads (M13 C3): small flat red pads on the outer upper arm,
 * flush with the sleeve, each with a soft halo — Call of Duty Mobile's enemy dress,
 * equipment rather than a marker. They replaced four emissive spheres on the arms and knees
 * that read as a rash: geometry floating at the centre of a bone, the same from every angle.
 *
 * Pixel arithmetic, so nobody is surprised: at 90° and 1920 px a 5 cm pad is ~5 px at 10 m,
 * ~2 px at 25 m and ~1 px at 50 m — and the first cut, at exactly that size and a 0.3 halo,
 * was read on a real display as part of the skin at 1.5 m (M13 C3 gate, 2026-09-14): 24 px
 * across a 2000 px frame at 5 m, on a shoulder that has red details of its own. So the pad is
 * twice the plan's size, the palette's red exactly (see the pad note below), its halo doubled, and it has the plan's
 * screen-space floor: below `PAD_MIN_SCREEN_FRACTION` of the frame height the whole frame is
 * scaled up so the pad holds ~6 px at 1080p. At range that is a red dot on the shoulder rather
 * than nothing. Past `ENEMY_LABEL_RANGE` it is the only tell an enemy has.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { TeamRelation } from '../../shared/ui/TeamColour';
import { ACTOR_INDICATOR_LAYER } from '../engine/Renderer';
import {
  INDICATOR_FRAME_ANCHORS,
  type ActorAvatar,
  type ActorIndicatorFrameAnchor,
} from '../characters/ActorAvatar';
import { cssHex, palette, type GameplayPalette } from '../ui/Palette';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** Canvas fill styles for one relation, derived from the live palette and nothing else. */
interface RelationColours {
  readonly name: string;
  readonly health: string;
}

/**
 * Shared surfaces and colours for every indicator the renderer draws.
 *
 * One pad geometry, one pad material and one halo material for the two hostile-only pads on
 * every body, and one colour table for every label. All follow the palette: `paletteSerial`
 * moves when it changes, and an indicator that sees a serial other than the one it last
 * painted with redraws its canvas on its next update. The repaint is therefore lazy and
 * per-indicator, and nobody has to walk the roster; the pad and halo materials are shared, so
 * they are repainted once, in the palette callback.
 */
export interface ActorIndicatorAssets {
  readonly padGeometry: THREE.BufferGeometry;
  readonly padMaterial: THREE.MeshBasicMaterial;
  readonly haloMaterial: THREE.SpriteMaterial;
  readonly colours: Readonly<Record<TeamRelation, RelationColours>>;
  /** Bumped on every palette change. Compared, never interpreted. */
  readonly paletteSerial: number;
  dispose(): void;
}

/** One shoulder's pad and its halo, placed together on the avatar's frame. */
interface ShoulderPad {
  readonly frame: THREE.Group;
  readonly pad: THREE.Mesh;
  readonly halo: THREE.Sprite;
}

export interface ActorIndicatorState {
  readonly displayName: string;
  readonly healthFraction: number;
  readonly relation: TeamRelation;
  readonly participating: boolean;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * How near an enemy has to be for their name and health to show, metres (the human, 2026-12-26).
 * Further off only the red shoulder marks are left. Team-mates keep theirs at any distance.
 */
export const ENEMY_LABEL_RANGE = 20;
/** How long the name and health stay up on an enemy the local player just hit, at any distance. */
export const ENEMY_LABEL_HIT_SECONDS = 3;

const MARKER_ANCHORS = INDICATOR_FRAME_ANCHORS;

/** The pad: 10 × 6 × 1 cm, long side down the arm, thin side out of the sleeve (+Z). */
const PAD_LENGTH = 0.1;
const PAD_WIDTH = 0.06;
const PAD_THICKNESS = 0.01;
const PAD_CORNER = 0.006;
/**
 * The pad is unlit and exactly the palette's hostile colour (2026-09-14, reported from a
 * networked match as "yellow instead of red").
 *
 * It was a `MeshStandardMaterial` at emissive 3.0 — the spheres had run 3.2 and 1.5 "read as
 * paint on the sleeve" — with `toneMapped: false` so the palette colour would reach the screen
 * unchanged. Those two choices cancel: without tone mapping there is no headroom above 1.0 per
 * channel, so an emissive of three times (0.80, 0.12, 0.07) clips red at 1.0 while green and
 * blue keep their headroom, and the sun's diffuse on top pushes it further. Measured in the
 * pane on Dunes: the pad's centre rendered **(255, 178, 142)** — salmon, and on a sunlit
 * shoulder paler still — for a palette colour of (232, 96, 76). Brighter than the palette's
 * red is not a colour this pipeline can show; it can only show a less red one.
 *
 * So the pad is a `MeshBasicMaterial`: no lighting term to add to, no emissive to clip, and
 * the rendered pixel is the palette's hex in every map and every light. That is also what
 * keeps it from reading as paint — paint shades with the light and an emitter does not, and
 * a patch that holds one colour on a shoulder that is otherwise lit reads as a device. The
 * halo below is still the glow.
 */
/** The halo: an additive sprite behind the pad. There is no bloom pass; this is the glow. */
const HALO_RADIUS = 0.14;
const HALO_ALPHA = 0.55;
const HALO_TEXTURE_SIZE = 64;
/**
 * The pad's long side must cover at least this fraction of the frame height: 6 px of 1080.
 * `scale = max(1, minPx / pxPerMetre(distance))`, the plan's one line, in frame fractions so it
 * needs no buffer size — only the camera's vertical field of view and the distance.
 */
const PAD_MIN_SCREEN_FRACTION = 6 / 1080;

const LABEL_WIDTH = 512;
const LABEL_HEIGHT = 160;
const LABEL_WORLD_WIDTH = 1.28;
const LABEL_WORLD_HEIGHT = LABEL_WORLD_WIDTH * (LABEL_HEIGHT / LABEL_WIDTH);
const LABEL_CLEARANCE = 0.38;
const HEALTH_SMOOTHING = 16;

/**
 * The health bar's geometry on the label canvas, named here because `drawLabel` draws it and
 * `update` has to know what a *visible* change to it is (2026-10-18, C4).
 *
 * `BAR_FILL_WIDTH` is the number that matters: the filled run is `fraction * BAR_FILL_WIDTH`
 * texels wide, so one texel is `1 / BAR_FILL_WIDTH` of health and anything finer cannot be
 * drawn. The repaint used to be gated at 1e-3, which is two and a half times finer than that —
 * so an exponential smoothing that approaches its target without reaching it repainted a
 * 512x160 canvas and re-uploaded its texture every frame for about a second after every hit,
 * on every body that had been hit, to move a bar by less than a pixel.
 */
const BAR_X = 52;
const BAR_Y = 92;
const BAR_HEIGHT = 34;
const BAR_WIDTH = LABEL_WIDTH - BAR_X * 2;
const BAR_FILL_WIDTH = BAR_WIDTH - 6;

/** The one type face a nameplate is drawn in. */
const LABEL_FONT_FAMILY = 'ui-sans-serif, system-ui, Segoe UI, Roboto, Arial, sans-serif';
//#endregion

// ==================================== CLASS ActorIndicator ==================================== \\
//#region Class ActorIndicator
/**
 * One actor's client-only IFF presentation: the nameplate over the head, and the two shoulder
 * pads on a hostile body.
 *
 * The avatar supplies animated semantic landmarks — a point for the head, a frame for each
 * shoulder — this object draws on them, and `BotRenderer` decides the viewer-relative relation
 * (`relationTo`, which is `isHostile` plus the neutral case no actor can be). None of those
 * layers needs to know the other's details.
 */
export class ActorIndicator {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly group = new THREE.Group();

  private readonly labelCanvas: HTMLCanvasElement;
  private readonly labelContext: CanvasRenderingContext2D;
  private readonly labelTexture: THREE.CanvasTexture;
  private readonly labelMaterial: THREE.SpriteMaterial;
  private readonly label: THREE.Sprite;
  private readonly pads = new Map<ActorIndicatorFrameAnchor, ShoulderPad>();
  private readonly head = new THREE.Vector3();
  private readonly labelPosition = new THREE.Vector3();
  private readonly framePosition = new THREE.Vector3();
  private readonly frameQuaternion = new THREE.Quaternion();
  private readonly parentQuaternion = new THREE.Quaternion();
  private readonly localPosition = new THREE.Vector3();
  /**
   * The group's world matrix, inverted, recomputed once per `update` (2026-10-18).
   *
   * `Object3D.worldToLocal` and `Object3D.getWorldQuaternion` both begin with
   * `updateWorldMatrix(true, false)` — a walk from the scene root down to this node,
   * recomposing every matrix on the way — and `update` has already made that walk before it
   * calls either of them. With a label and two shoulder frames that was the same chain walked
   * three or four times per body per frame.
   *
   * Measured in a solo match on Foundry, nine bodies, with the indicator at its real depth of
   * four: `worldToLocal` 2.555 us against 0.075 us for applying a cached inverse, and
   * `getWorldQuaternion` 1.900 us against 0.250 us for decomposing `matrixWorld` directly.
   * At the call counts that scene produces — 12.5 `worldToLocal` and 6.8 `getWorldQuaternion`
   * a frame — that is about **37 us a frame**, roughly a twelfth of what `updateMatrixWorld`
   * costs the whole client. Small, and it scales with the roster.
   */
  private readonly inverseWorld = new THREE.Matrix4();
  /** `Matrix4.decompose` needs somewhere to put the parts nobody here wants. */
  private readonly decomposedPosition = new THREE.Vector3();
  private readonly decomposedScale = new THREE.Vector3();

  private shownHealth = 1;
  private paintedHealth = -1;
  private paintedName = '';
  private paintedRelation: TeamRelation | null = null;
  private paintedPaletteSerial = -1;
  private wasVisible = false;
  /** Seconds left of `ENEMY_LABEL_HIT_SECONDS`. */
  private hitSeconds = 0;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(
    entityId: number,
    private readonly assets: ActorIndicatorAssets,
  ) {
    this.group.name = `actor-indicator:${entityId}`;

    this.labelCanvas = document.createElement('canvas');
    this.labelCanvas.width = LABEL_WIDTH;
    this.labelCanvas.height = LABEL_HEIGHT;
    const context = this.labelCanvas.getContext('2d');
    if (context === null) throw new Error('2D canvas context unavailable; cannot build actor indicators.');
    this.labelContext = context;
    this.labelTexture = new THREE.CanvasTexture(this.labelCanvas);
    this.labelTexture.colorSpace = THREE.SRGBColorSpace;
    this.labelTexture.minFilter = THREE.LinearFilter;
    this.labelTexture.magFilter = THREE.LinearFilter;
    this.labelMaterial = new THREE.SpriteMaterial({
      map: this.labelTexture,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      toneMapped: false,
    });
    this.label = new THREE.Sprite(this.labelMaterial);
    this.label.name = 'actor-indicator:label';
    this.label.scale.set(LABEL_WORLD_WIDTH, LABEL_WORLD_HEIGHT, 1);
    this.label.layers.set(ACTOR_INDICATOR_LAYER);
    this.group.add(this.label);

    for (const anchor of MARKER_ANCHORS) {
      const shoulder = this.buildShoulderPad(anchor);
      this.pads.set(anchor, shoulder);
      this.group.add(shoulder.frame);
    }
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Reconcile position, visibility, relation colours, the pads, and the smoothly rendered HP
   * value. `camera` sizes the pads' screen-space floor; without one they stay at world size.
   */
  update(state: ActorIndicatorState, avatar: ActorAvatar, dt: number, camera?: THREE.PerspectiveCamera): void {
    if (!state.participating || !avatar.getIndicatorAnchor('head', this.head)) {
      this.group.visible = false;
      this.wasVisible = false;
      this.hitSeconds = 0;
      return;
    }

    this.group.visible = true;
    // The one ancestor walk this method makes. `inverseWorld` and the parent rotation below
    // are both read out of the matrix it produces, so nothing after this walks again — see
    // `inverseWorld`. Nothing between here and the last `placeAtWorld` moves `group` itself,
    // only its children, so the matrix stays true for the whole method.
    this.group.updateWorldMatrix(true, false);
    this.inverseWorld.copy(this.group.matrixWorld).invert();

    this.placeLabel();
    // Hostile bodies wear the pads; friendly ones rely on the plate.
    this.placePads(state.relation === 'HOSTILE', avatar, camera);
    this.advanceShownHealth(clamp01(state.healthFraction), dt);
    this.hitSeconds = Math.max(0, this.hitSeconds - dt);
    this.label.visible = this.labelShown(state.relation, camera);
    if (this.label.visible) this.repaintIfChanged(normaliseName(state.displayName), state.relation);
  }

  /** The local player hit this body: its name and health come back for a while. */
  markHit(): void {
    this.hitSeconds = ENEMY_LABEL_HIT_SECONDS;
  }

  dispose(): void {
    this.labelTexture.dispose();
    this.labelMaterial.dispose();
    // Out of the layer as well as emptied (#66). Clearing alone left one empty `THREE.Group`
    // behind for every actor that had ever left, which nothing drew and everything traversed.
    // Here rather than at the call site so it matches what the body half already does.
    this.group.removeFromParent();
    this.group.clear();
    this.pads.clear();
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * The frame is the avatar's; the pad sits half its thickness out along +Z so its back
   * face is on the sleeve, and the halo sits on the surface behind it, billboarded.
   */
  private buildShoulderPad(anchor: ActorIndicatorFrameAnchor): ShoulderPad {
    const frame = new THREE.Group();
    frame.name = `actor-indicator:${anchor}`;
    const pad = new THREE.Mesh(this.assets.padGeometry, this.assets.padMaterial);
    pad.name = 'pad';
    pad.position.z = PAD_THICKNESS * 0.5;
    pad.castShadow = false;
    pad.receiveShadow = false;
    pad.layers.set(ACTOR_INDICATOR_LAYER);
    const halo = new THREE.Sprite(this.assets.haloMaterial);
    halo.name = 'halo';
    halo.scale.set(HALO_RADIUS * 2, HALO_RADIUS * 2, 1);
    halo.layers.set(ACTOR_INDICATOR_LAYER);
    frame.add(halo, pad);
    return { frame, pad, halo };
  }

  /** Without a camera there is no distance to judge by, so the label stays. */
  private labelShown(relation: TeamRelation, camera?: THREE.PerspectiveCamera): boolean {
    if (relation !== 'HOSTILE' || this.hitSeconds > 0 || camera === undefined) return true;
    return this.head.distanceTo(camera.position) <= ENEMY_LABEL_RANGE;
  }

  /** The nameplate hangs a fixed clearance above the head landmark. */
  private placeLabel(): void {
    this.labelPosition.copy(this.head);
    this.labelPosition.y += LABEL_CLEARANCE;
    this.placeAtWorld(this.label, this.labelPosition);
  }

  /**
   * Put both pads on the shoulders the avatar reports, or hide the ones it will not place.
   *
   * The frames arrive in world space, so each one is turned back into the group's own frame
   * through the parent rotation taken off the matrix `update` already refreshed.
   */
  private placePads(hostile: boolean, avatar: ActorAvatar, camera?: THREE.PerspectiveCamera): void {
    // What `getWorldQuaternion` does, without the walk it would repeat first.
    this.group.matrixWorld.decompose(this.decomposedPosition, this.parentQuaternion, this.decomposedScale);
    this.parentQuaternion.invert();
    for (const anchor of MARKER_ANCHORS) {
      const shoulder = this.pads.get(anchor);
      if (shoulder === undefined) continue;
      if (!hostile || !avatar.getIndicatorFrame(anchor, this.framePosition, this.frameQuaternion)) {
        shoulder.frame.visible = false;
        continue;
      }
      this.placeAtWorld(shoulder.frame, this.framePosition);
      shoulder.frame.quaternion.copy(this.parentQuaternion).multiply(this.frameQuaternion);
      shoulder.frame.scale.setScalar(camera === undefined ? 1 : this.padFloorScale(camera));
      shoulder.frame.visible = true;
    }
  }

  /**
   * Slide the drawn HP toward the authoritative one, frame-rate independently.
   *
   * A body that has just come back into view shows its real value rather than sliding up to
   * it from whatever it had when it left.
   */
  private advanceShownHealth(targetHealth: number, dt: number): void {
    if (!this.wasVisible) {
      this.shownHealth = targetHealth;
    } else {
      const safeDt = Math.max(0, Math.min(dt, 0.1));
      const blend = 1 - Math.exp(-HEALTH_SMOOTHING * safeDt);
      this.shownHealth += (targetHealth - this.shownHealth) * blend;
      if (Math.abs(targetHealth - this.shownHealth) < 1e-4) this.shownHealth = targetHealth;
    }
    this.wasVisible = true;
  }

  /** Repaint only when something a reader could see has actually moved. See `BAR_FILL_WIDTH`. */
  private repaintIfChanged(name: string, relation: TeamRelation): void {
    if (
      name !== this.paintedName ||
      relation !== this.paintedRelation ||
      this.assets.paletteSerial !== this.paintedPaletteSerial ||
      barTexel(this.shownHealth) !== barTexel(this.paintedHealth)
    ) {
      this.drawLabel(name, relation, this.shownHealth);
      this.paintedName = name;
      this.paintedRelation = relation;
      this.paintedPaletteSerial = this.assets.paletteSerial;
      this.paintedHealth = this.shownHealth;
    }
  }

  /**
   * How much to grow a pad at `framePosition` so its long side covers `PAD_MIN_SCREEN_FRACTION`
   * of the frame height; 1 when it already does. A perspective camera's frame height at
   * distance d is `2 d tan(fov / 2)`, so the pad's fraction is `PAD_LENGTH / that`.
   */
  private padFloorScale(camera: THREE.PerspectiveCamera): number {
    const distance = this.framePosition.distanceTo(camera.position);
    const frameHeight = 2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5);
    if (frameHeight <= 0) return 1;
    return Math.max(1, (PAD_MIN_SCREEN_FRACTION * frameHeight) / PAD_LENGTH);
  }

  /**
   * Put `node`, a child of `group`, at a world position.
   *
   * Only safe after `update` has refreshed `inverseWorld`, which is the one place that calls
   * it. `group.worldToLocal` would be the same arithmetic with an ancestor walk in front of
   * it, and that walk has already happened this frame.
   */
  private placeAtWorld(node: THREE.Object3D, position: THREE.Vector3): void {
    this.localPosition.copy(position).applyMatrix4(this.inverseWorld);
    node.position.copy(this.localPosition);
  }

  private drawLabel(name: string, relation: TeamRelation, health: number): void {
    const ctx = this.labelContext;
    const colours = this.assets.colours[relation];
    ctx.clearRect(0, 0, LABEL_WIDTH, LABEL_HEIGHT);

    ctx.fillStyle = 'rgba(4, 7, 12, 0.82)';
    ctx.fillRect(8, 8, LABEL_WIDTH - 16, LABEL_HEIGHT - 16);
    ctx.strokeStyle = colours.name;
    ctx.globalAlpha = 0.8;
    ctx.lineWidth = 3;
    ctx.strokeRect(9.5, 9.5, LABEL_WIDTH - 19, LABEL_HEIGHT - 19);
    ctx.globalAlpha = 1;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = colours.name;
    ctx.font = `800 38px ${LABEL_FONT_FAMILY}`;
    ctx.fillText(name, LABEL_WIDTH * 0.5, 49, LABEL_WIDTH - 42);

    this.drawHealthBar(ctx, colours.health, health);

    this.labelTexture.needsUpdate = true;
  }

  /** The bar, its border, and the four-segment grid drawn over it. */
  private drawHealthBar(ctx: CanvasRenderingContext2D, fill: string, health: number): void {
    const barX = BAR_X;
    const barY = BAR_Y;
    const barWidth = BAR_WIDTH;
    const barHeight = BAR_HEIGHT;
    const innerX = barX + 3;
    const innerY = barY + 3;
    const innerWidth = BAR_FILL_WIDTH;
    const innerHeight = barHeight - 6;

    ctx.fillStyle = 'rgba(0, 0, 0, 0.9)';
    ctx.fillRect(barX, barY, barWidth, barHeight);
    ctx.fillStyle = fill;
    // Deliberately continuous: the four vertical lines below are only a quick-read grid.
    ctx.fillRect(innerX, innerY, innerWidth * clamp01(health), innerHeight);
    ctx.strokeStyle = 'rgba(232, 238, 248, 0.86)';
    ctx.lineWidth = 2;
    ctx.strokeRect(barX + 1, barY + 1, barWidth - 2, barHeight - 2);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
    ctx.lineWidth = 3;
    for (let segment = 1; segment < 4; segment++) {
      const x = innerX + (innerWidth * segment) / 4;
      ctx.beginPath();
      ctx.moveTo(x, innerY);
      ctx.lineTo(x, innerY + innerHeight);
      ctx.stroke();
    }
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
export function buildActorIndicatorAssets(): ActorIndicatorAssets {
  const padGeometry = new RoundedBoxGeometry(PAD_LENGTH, PAD_WIDTH, PAD_THICKNESS, 2, PAD_CORNER);
  const padMaterial = new THREE.MeshBasicMaterial({ toneMapped: false });
  const haloTexture = buildHaloTexture();
  const haloMaterial = new THREE.SpriteMaterial({
    map: haloTexture,
    blending: THREE.AdditiveBlending,
    transparent: true,
    opacity: HALO_ALPHA,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
  });

  const assets = {
    padGeometry,
    padMaterial,
    haloMaterial,
    colours: relationColours(palette.current),
    paletteSerial: 0,
    dispose(): void {
      unsubscribe();
      padGeometry.dispose();
      padMaterial.dispose();
      haloMaterial.dispose();
      haloTexture.dispose();
    },
  };

  // Called once immediately, which is what paints the materials in the first place.
  const unsubscribe = palette.onChange((p) => {
    padMaterial.color.setHex(p.hostile);
    haloMaterial.color.setHex(p.hostile);
    assets.colours = relationColours(p);
    assets.paletteSerial++;
  });

  return assets;
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/** Which texel the bar's fill ends on: the whole of what a repaint can change. */
function barTexel(health: number): number {
  return Math.round(clamp01(health) * BAR_FILL_WIDTH);
}

/**
 * The colours the label paints with, as a function of the palette.
 *
 * Taken from `ui/Palette` rather than written here, for the reason `Palette.ts` gives at
 * length: a colourblind mode is a palette swap, and it reaches a surface only if that surface
 * asked the palette. The old `BotMesh` body tint did; the first cut of this file did not, so
 * under deuteranopia the minimap dot went amber while the body in front of the player kept
 * glowing a red the player could not see. NEUTRAL cannot occur for an actor — every body is on
 * side A or B — but `TeamRelation` has three values and the table is complete so the type
 * system, not a runtime branch, guarantees a colour.
 */
function relationColours(p: GameplayPalette): Readonly<Record<TeamRelation, RelationColours>> {
  return {
    FRIENDLY: { name: cssHex(p.friendly), health: cssHex(p.local) },
    HOSTILE: { name: cssHex(p.hostile), health: cssHex(p.hostile) },
    NEUTRAL: { name: cssHex(p.neutral), health: cssHex(p.local) },
  };
}

/** A soft radial falloff, white on transparent; the sprite material tints it. */
function buildHaloTexture(): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = HALO_TEXTURE_SIZE;
  canvas.height = HALO_TEXTURE_SIZE;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('2D canvas context unavailable; cannot build the pad halo.');
  const half = HALO_TEXTURE_SIZE / 2;
  const gradient = ctx.createRadialGradient(half, half, 0, half, half, half);
  gradient.addColorStop(0, 'rgba(255, 255, 255, 1)');
  gradient.addColorStop(0.45, 'rgba(255, 255, 255, 0.45)');
  gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, HALO_TEXTURE_SIZE, HALO_TEXTURE_SIZE);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function normaliseName(name: string): string {
  const trimmed = name.trim();
  return trimmed === '' ? 'OPERATIVE' : trimmed.toUpperCase();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}
//#endregion
