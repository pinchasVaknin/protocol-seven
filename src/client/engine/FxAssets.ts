/**
 * Generated art for `Fx` (brief S2: zero external assets).
 *
 * Split out of `Fx.ts` because it is content, not behaviour: `Fx` is a pool manager and
 * this is a handful of canvases and a fistful of quads. Every seed here is fixed, so a
 * build always looks identical.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Rng } from '../../shared/core/Rng';
import { DECAL_HOLE_FRACTION, DECAL_RIM_FRACTION } from '../../shared/world/maps/materials';
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** Two crossed quads plus a forward-facing star: cheap, and reads from every angle. */
/**
 * The flash: a star facing down the barrel and two crossed tongues of fire running out of it.
 *
 * Local -Z is the way the round went, and the muzzle is the origin, so the same geometry hangs
 * off the viewmodel and stands in the world for everybody else's shots. The star reads from in
 * front and behind, the tongues from the side; the texture holds one in each half.
 */
export function buildFlashGeometry(): THREE.BufferGeometry {
  const star = new THREE.PlaneGeometry(0.26, 0.26);
  const parts = [halfOf(star, 0)];
  for (const roll of [0, Math.PI / 2]) {
    const tongue = new THREE.PlaneGeometry(0.42, 0.2);
    // The plane's left edge is the muzzle: slide it there, then lay it along -Z.
    tongue.translate(0.19, 0, 0);
    tongue.rotateY(Math.PI / 2);
    tongue.rotateZ(roll);
    parts.push(halfOf(tongue, 0.5));
  }
  const merged = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  return merged;
}

/** Point a plane's texture at one half of the flash sheet. */
function halfOf(plane: THREE.PlaneGeometry, from: number): THREE.PlaneGeometry {
  const uv = plane.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setX(i, from + uv.getX(i) * 0.5);
  return plane;
}

/** The sheet `buildFlashGeometry` is mapped on: the star in the left half, the tongue in the right. */
export function buildFlashTexture(): THREE.Texture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size * 2;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('2D canvas context unavailable; cannot build the muzzle flash.');
  const mid = size / 2;
  const rng = new Rng(0x51a7_0c3d);

  glow(ctx, mid, mid, mid * 0.96);
  // Uneven spikes: an even star reads as a sparkle, not as burning gas.
  ctx.fillStyle = 'rgba(255,238,196,0.85)';
  const spikes = 9;
  for (let i = 0; i < spikes; i++) {
    const angle = ((i + rng.range(-0.3, 0.3)) / spikes) * Math.PI * 2;
    spike(ctx, mid, mid, angle, mid * rng.range(0.55, 0.97), rng.range(3, 6));
  }

  // The tongue: white at the muzzle, orange down its length, gone before the edge of the sheet.
  for (let i = 0; i < 9; i++) {
    const t = i / 8;
    glow(ctx, size + size * (0.25 + t * 0.6), mid, mid * (0.36 * (1 - t) + 0.12));
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function glow(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number): void {
  const g = ctx.createRadialGradient(x, y, 0, x, y, radius);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.3, 'rgba(255,226,160,0.85)');
  g.addColorStop(0.65, 'rgba(255,146,46,0.32)');
  g.addColorStop(1, 'rgba(255,110,16,0)');
  ctx.fillStyle = g;
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

function spike(ctx: CanvasRenderingContext2D, x: number, y: number, angle: number, length: number, width: number): void {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  ctx.beginPath();
  ctx.moveTo(x - s * width, y + c * width);
  ctx.lineTo(x + c * length, y + s * length);
  ctx.lineTo(x + s * width, y - c * width);
  ctx.fill();
}

export function buildDecalTexture(anisotropy: number): THREE.Texture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('2D canvas context unavailable; cannot build bullet decals.');
  const rng = new Rng(0x2c9e_a11d);

  /**
   * Radii as fractions of the quad, from the one place they are declared.
   *
   * `DECAL_HOLE_FRACTION` and `DECAL_RIM_FRACTION` are diameters, because that is the useful
   * unit at the call site that converts them to centimetres. Here they are halved back into the
   * radii the canvas wants. They live beside `decalRadius` in `materials.ts` rather than here
   * because they are the units it is denominated in — a metre value for a hole means nothing
   * without them (playtest round 5, F3).
   */
  const holeR = size * (DECAL_HOLE_FRACTION / 2);
  const rimR = size * (DECAL_RIM_FRACTION / 2);

  /**
   * The pale rim, and it is brighter and tighter than it was (F3).
   *
   * The old gradient ran from 0.55 alpha at 12% out to nothing at 48%, which is a *wash* rather
   * than a rim: on a light wall the whole thing disappeared and left the dark hole alone, which
   * is the "soft black blob" the report describes. Displaced material sits in a band just
   * outside the hole, so the peak is moved to the hole's edge, raised, and given somewhere to
   * fall off to — the outer two thirds are nearly clear, which is also what keeps the mark from
   * reading as a smudge the size of the quad.
   */
  const ring = ctx.createRadialGradient(size / 2, size / 2, holeR * 0.9, size / 2, size / 2, rimR);
  ring.addColorStop(0, 'rgba(226,221,210,0.85)');
  ring.addColorStop(0.3, 'rgba(198,192,182,0.5)');
  ring.addColorStop(0.65, 'rgba(150,145,138,0.16)');
  ring.addColorStop(1, 'rgba(150,145,138,0)');
  ctx.fillStyle = ring;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, rimR, 0, Math.PI * 2);
  ctx.fill();

  // The hole itself, dark to its edge rather than fading out into the rim: the boundary between
  // the two is what makes it read as a hole with a lip rather than as a stain.
  const hole = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, holeR);
  hole.addColorStop(0, 'rgba(10,10,12,1)');
  hole.addColorStop(0.78, 'rgba(16,16,18,0.94)');
  hole.addColorStop(1, 'rgba(26,26,28,0)');
  ctx.fillStyle = hole;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, holeR, 0, Math.PI * 2);
  ctx.fill();

  // Chipping, scattered through the rim band rather than across the whole quad.
  for (let i = 0; i < 40; i++) {
    const angle = rng.float() * Math.PI * 2;
    const r = rng.range(holeR * 0.9, rimR * 0.8);
    ctx.fillStyle = `rgba(20,20,22,${rng.range(0.1, 0.4)})`;
    ctx.fillRect(
      size / 2 + Math.cos(angle) * r,
      size / 2 + Math.sin(angle) * r,
      rng.range(1, 3),
      rng.range(1, 3),
    );
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}
//#endregion
