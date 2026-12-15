import type { MapDef } from '../world/maps/types';
import { BAKED_EXPOSURE } from './BakedExposure.generated';

/**
 * How many observers saw each bucket of a map, worked out once on a developer's machine and
 * kept in the repository, so the match never pays for it.
 *
 * Exposure is a function of the map alone: it is the share of the patrol points that have a
 * clear line to a bucket's sample, and neither the patrol points nor the rays read the match
 * seed. On Crownstone it is a million rays (5 s on a fast machine, about half a minute on the
 * free server) for 14 kB of answer, and it was the largest single cost of a match's first
 * minute (production log, 2026-12-15). Traffic is *not* here: its route pairs are drawn from
 * the match seed.
 *
 * `MapAnalysis` takes this in place of its first pass when the numbers fit the map it is
 * working on, and works the pass out itself when they do not, so a stale table costs time and
 * never correctness. `scripts/bake-analysis.test.mjs` is what keeps the table current: it
 * works every map out again and fails the gate when a map, or the code that casts the rays,
 * has moved. `npm run bake:analysis` rewrites it.
 */
export interface BakedExposure {
  /** How many observers cast at each bucket; the divisor of every count. */
  readonly observers: number;
  /** Per bucket, how many of those observers saw it. */
  readonly counts: Uint16Array;
}

/** What the generated table holds for one map. The counts are base64 of little-endian `Uint16`. */
export interface BakedExposureRecord {
  /** `hashMapInputs` of the map it was cut from; a fast way to say *this map has moved*. */
  readonly hash: string;
  readonly observers: number;
  readonly data: string;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 of `counts`, two bytes each, low byte first. Written here because `shared/` has no `btoa`. */
export function encodeCounts(counts: Uint16Array): string {
  const bytes = new Uint8Array(counts.length * 2);
  for (let i = 0; i < counts.length; i++) {
    const v = counts[i] ?? 0;
    bytes[i * 2] = v & 0xff;
    bytes[i * 2 + 1] = v >> 8;
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    const n = (a << 16) | (b << 8) | c;
    out += ALPHABET[(n >> 18) & 63];
    out += ALPHABET[(n >> 12) & 63];
    out += i + 1 < bytes.length ? ALPHABET[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? ALPHABET[n & 63] : '=';
  }
  return out;
}

/** The inverse of `encodeCounts`. */
export function decodeCounts(text: string): Uint16Array {
  const clean = text.replace(/=+$/, '');
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let at = 0;
  for (let i = 0; i < clean.length; i += 4) {
    let n = 0;
    let digits = 0;
    for (let j = 0; j < 4 && i + j < clean.length; j++) {
      n = (n << 6) | ALPHABET.indexOf(clean[i + j] ?? 'A');
      digits++;
    }
    n <<= (4 - digits) * 6;
    if (at < bytes.length) bytes[at++] = (n >> 16) & 0xff;
    if (at < bytes.length) bytes[at++] = (n >> 8) & 0xff;
    if (at < bytes.length) bytes[at++] = n & 0xff;
  }
  const counts = new Uint16Array(bytes.length >> 1);
  for (let i = 0; i < counts.length; i++) counts[i] = (bytes[i * 2] ?? 0) | ((bytes[i * 2 + 1] ?? 0) << 8);
  return counts;
}

/**
 * A fingerprint of what shapes a map's walls and its navmesh: the brushes, the props, the
 * models, the climb zones and every `nav*` setting. Lights, spawns and the rest are left out,
 * so retuning a lamp does not ask for a re-bake.
 */
export function hashMapInputs(def: MapDef): string {
  const navSettings = Object.keys(def)
    .filter((key) => key.startsWith('nav'))
    .sort()
    .map((key) => [key, (def as unknown as Record<string, unknown>)[key]]);
  const text = JSON.stringify([def.brushes, def.props, def.models ?? null, def.climbZones ?? null, navSettings]);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** The table's record for `mapId` as numbers, or null when the map has none. */
export function bakedExposureFor(mapId: string): BakedExposure | null {
  const record = BAKED_EXPOSURE[mapId];
  if (record === undefined) return null;
  return { observers: record.observers, counts: decodeCounts(record.data) };
}
