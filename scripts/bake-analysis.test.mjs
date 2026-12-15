/**
 * The bot analysis's exposure, worked out once and kept in `BakedExposure.generated.ts`.
 *
 * Two jobs in one file, because they are the same computation:
 *
 *   npm run bake:analysis   rewrites the table (this file, with BAKE_ANALYSIS=1)
 *   npm run test / check    fails when the table is not what the maps and the ray code give now
 *
 * The check works every map's exposure out again, live, and compares it with what is stored, so
 * it catches a moved wall (the fingerprint says so first, in plain words) and equally a change to
 * the navmesh bake, the patrol sampling or the ray casts, which no fingerprint of the map would
 * see. It costs about six seconds, nearly all of it Crownstone's million rays.
 *
 * It lives under scripts/ because it writes a file, and `shared/` is compiled without Node.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { installClock } from '../src/shared/core/Clock';
import { createGameBus } from '../src/shared/core/Events';
import { DamageSystem } from '../src/shared/combat/DamageSystem';
import { HitboxRig } from '../src/shared/combat/HitboxRig';
import { DEFAULT_HEALTH_CONFIG, Health } from '../src/shared/player/Health';
import { DEFAULT_MOVEMENT_CONFIG } from '../src/shared/player/MovementConfig';
import { DEFAULT_VIEWMODEL_CONFIG } from '../src/shared/weapons/ViewmodelConfig';
import { loadMapCollision } from '../src/shared/world/MapLoader';
import { MAPS } from '../src/shared/modes/ModeRegistry';
import { DEFAULT_SCHEDULER } from '../src/shared/ai/AiScheduler';
import { BotDirector } from '../src/shared/ai/BotDirector';
import { DEFAULT_PERCEPTION, DEFAULT_TIERS } from '../src/shared/ai/DifficultyTiers';
import { BAKED_EXPOSURE } from '../src/shared/ai/BakedExposure.generated';
import { encodeCounts, hashMapInputs } from '../src/shared/ai/BakedExposure';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/shared/ai/BakedExposure.generated.ts');
const BAKING = process.env.BAKE_ANALYSIS === '1';
const SLICE = 20000;

// The bake times itself, so it needs a clock; nothing here reads the number.
let fakeNow = 0;
installClock({ nowMs: () => fakeNow++ });

/** The exposure of one map, worked out live: a director with no table, run until that pass is over. */
function workOut(entry) {
  const bus = createGameBus();
  const rig = new HitboxRig();
  rig.setTransform(0, 0, 0, 0);
  const player = {
    entityId: 0, displayName: 'BAKE', health: new Health(DEFAULT_HEALTH_CONFIG), rig, team: 'A',
    px: 0, py: 0, pz: 0, yaw: 0, vx: 0, vz: 0, eyeHeight: 1.6, aimHeight: 1.26,
    quiet: false, participating: true, glinting: false,
  };
  const director = new BotDirector({
    world: loadMapCollision(entry.def).collision,
    mapDef: entry.def,
    bus,
    damage: new DamageSystem(bus),
    movement: DEFAULT_MOVEMENT_CONFIG,
    healthConfig: DEFAULT_HEALTH_CONFIG,
    viewmodelConfig: DEFAULT_VIEWMODEL_CONFIG,
    tiers: DEFAULT_TIERS,
    perceptionConfig: DEFAULT_PERCEPTION,
    scheduler: DEFAULT_SCHEDULER,
    player,
    seed: 1,
    bakedExposure: null,
  });
  const analysis = director.analysis;
  if (analysis === null) throw new Error(`${entry.id}: no analysis`);
  while (!analysis.exposureDone) analysis.step(SLICE);
  const baked = analysis.bakedExposure();
  return { hash: hashMapInputs(entry.def), observers: baked.observers, data: encodeCounts(baked.counts) };
}

function render(table) {
  const rows = Object.entries(table).map(([id, r]) => {
    const chunks = r.data.match(/.{1,96}/g) ?? [''];
    const data = chunks.map((c) => `      '${c}',`).join('\n');
    return `  ${id}: {\n    hash: '${r.hash}',\n    observers: ${r.observers},\n    data: [\n${data}\n    ].join(''),\n  },`;
  });
  return [
    "import type { BakedExposureRecord } from './BakedExposure';",
    '',
    '/** Written by `npm run bake:analysis`. Do not edit by hand. */',
    'export const BAKED_EXPOSURE: Readonly<Record<string, BakedExposureRecord>> = {',
    ...rows,
    '};',
    '',
  ].join('\n');
}

const fresh = new Map();

describe('exposure baked ahead of time', () => {
  for (const entry of MAPS) {
    it(`${entry.id} matches what its map gives now`, () => {
      const now = workOut(entry);
      fresh.set(entry.id, now);
      if (BAKING) return;
      const stored = BAKED_EXPOSURE[entry.id];
      const how = 'run `npm run bake:analysis` and commit the result';
      expect(stored, `${entry.id} has no baked exposure: ${how}`).toBeDefined();
      expect(stored.hash, `${entry.id}: the map has changed since it was baked: ${how}`).toBe(now.hash);
      expect(stored.observers, `${entry.id}: the patrol sampling has changed: ${how}`).toBe(now.observers);
      expect(stored.data === now.data, `${entry.id}: the rays now give other numbers (the bake, the sampling or the casts changed): ${how}`).toBe(true);
    }, 180_000);
  }

  it('writes the table when asked to', () => {
    if (!BAKING) return;
    const table = {};
    for (const entry of MAPS) table[entry.id] = fresh.get(entry.id);
    fs.writeFileSync(OUT, render(table));
    console.log(`bake:analysis wrote ${Object.keys(table).length} maps to ${OUT}`);
  });

  it('holds nothing for a map that is not in the registry', () => {
    const ids = new Set(MAPS.map((m) => m.id));
    for (const id of Object.keys(BAKED_EXPOSURE)) expect(ids.has(id), `${id} is baked but is not a map`).toBe(true);
  });
});
