import { installClock } from '../shared/core/Clock';
import { nodeClock } from './NodeClock';
import {
  collidingSamples,
  COUNTDOWN_SECONDS,
  DIVE_SECONDS,
  EYE_RADIUS,
  introSeconds,
  matchStartSeconds,
  planIntro,
  RETURN_SECONDS,
  TOP_HOLD_SECONDS,
  type IntroPlan,
} from '../shared/cinematic/IntroPlan';
import { MAPS, modesForMap } from '../shared/modes/ModeRegistry';
import { capsuleBoxPenetration, makeContact } from '../shared/world/Geometry';
import { loadMapCollision } from '../shared/world/MapLoader';

/**
 * The match intro, planned and tested for every map × mode (M15, Gate C).
 *
 * `planIntro` is pure `shared/` geometry, so it runs here on the server build with no browser:
 * each map's collision is loaded the way `MapBakery` loads it at boot, every mode the map can
 * run is planned from each of the map's spawn zones, the whole camera path is sampled every
 * 25 cm, and two things are asserted —
 *
 *   1. **No sample is inside a collider.** A 25 cm sphere at the eye against the map's own
 *      `CollisionWorld`. The dive comes down out of open air, so the way this fails is the
 *      last stretch of it, into a spawn that stands under something.
 *   2. **The plan fits the freeze.** Its two segments total `introSeconds` — the freeze less
 *      the return blend and the countdown (M17, C2) — and each is its own budget.
 *
 * **No navmesh since 2026-12-13.** The three phases this replaced walked the bots' own route
 * from the spawn to the centre, so the harness had to bake every map's navmesh to plan one.
 * The dive is a fall through open air; it needs the collision world to be checked against and
 * nothing to be routed over, and the bake is gone from here with it.
 *
 * It prints each plan's top height, what the ceiling clamp took off it, and the dive's length,
 * so the numbers a fix is written against are in the log rather than in somebody's head. Exits
 * 1 on any violation, which is what makes it an instrument and not a report.
 *
 *   npm run intro
 *   node dist-server/intro.js --debug   (names the collider the first bad sample is in)
 */

const FOV_DEG = 60;
const SAMPLE_STEP = 0.25;

interface Row {
  readonly map: string;
  readonly mode: string;
  readonly spawn: string;
  readonly plan: IntroPlan;
  /** The mode's intro budget on this map, and the freeze it sets. */
  readonly budget: number;
  readonly freeze: number;
  readonly hits: number;
  readonly firstHit: string;
  readonly overBudget: string[];
}

function fmt(n: number, digits = 1): string {
  return n.toFixed(digits);
}

function main(): void {
  // The navmesh bake reads the clock for its own timing; nothing here simulates.
  installClock(nodeClock);
  const rows: Row[] = [];
  let planned = 0;

  for (const map of MAPS) {
    const collision = loadMapCollision(map.def);
    const modes = modesForMap(map.id).filter((m) => m.populatesRoster);
    for (const mode of modes) {
      for (const spawn of map.def.spawns) {
        planned++;
        const plan = planIntro({
          def: map.def,
          collision: collision.collision,
          modeId: mode.id,
          spawn: spawn.position,
          spawnYaw: spawn.facingYaw,
          fovDeg: FOV_DEG,
        });
        const bad = collidingSamples(plan, collision.collision, SAMPLE_STEP, EYE_RADIUS);
        const first = bad[0];
        if (first !== undefined && process.argv.includes('--debug')) {
          const set = collision.collision.colliders;
          const near: string[] = [];
          const contact = makeContact();
          for (let i = 0; i < set.count; i++) {
            if (!capsuleBoxPenetration(set, i, first.x, first.y, first.z, first.x, first.y, first.z, EYE_RADIUS, contact)) continue;
            const cx = set.center[i * 3]!, cy = set.center[i * 3 + 1]!, cz = set.center[i * 3 + 2]!;
            const hx = set.half[i * 3]!, hy = set.half[i * 3 + 1]!, hz = set.half[i * 3 + 2]!;
            near.push(`box ${i} centre (${fmt(cx)}, ${fmt(cy)}, ${fmt(cz)}) half (${fmt(hx)}, ${fmt(hy)}, ${fmt(hz)}) depth ${fmt(contact.depth, 3)} n (${fmt(contact.nx)}, ${fmt(contact.ny)}, ${fmt(contact.nz)})`);
          }
          const toLanding = Math.hypot(plan.landing.x - first.x, plan.landing.y - first.y, plan.landing.z - first.z);
          console.log(`  debug ${map.name} ${mode.id} ${spawn.team}: first bad sample ${first.segment} at (${fmt(first.x)}, ${fmt(first.y)}, ${fmt(first.z)}); ${fmt(toLanding, 2)} m short of the landing; ${near.join(' | ')}`);
        }
        const overBudget: string[] = [];
        const budget = introSeconds(map.def, mode.id);
        if (Math.abs(plan.seconds - budget) > 1e-6) overBudget.push(`total ${fmt(plan.seconds, 2)} s, not ${fmt(budget, 2)} s`);
        const top = plan.segments.find((s) => s.kind === 'top');
        if (top === undefined || Math.abs(top.seconds - TOP_HOLD_SECONDS) > 1e-6) {
          overBudget.push(`top ${top === undefined ? 'missing' : `${fmt(top.seconds, 2)} s`}`);
        }
        const dive = plan.segments.find((s) => s.kind === 'dive');
        if (dive === undefined || Math.abs(dive.seconds - DIVE_SECONDS) > 1e-6) {
          overBudget.push(`dive ${dive === undefined ? 'missing' : `${fmt(dive.seconds, 2)} s`}`);
        }
        // The camera has to end where the player is, or the blend after it is a jump cut.
        const landed = Math.hypot(plan.landing.x - spawn.position.x, plan.landing.z - spawn.position.z);
        if (landed > 1e-6) overBudget.push(`lands ${fmt(landed, 2)} m off the spawn`);
        rows.push({
          map: map.name,
          mode: mode.id,
          spawn: `${spawn.team}@(${fmt(spawn.position.x, 0)}, ${fmt(spawn.position.z, 0)})`,
          plan,
          budget,
          freeze: matchStartSeconds(map.def, mode.id),
          hits: bad.length,
          firstHit:
            first === undefined
              ? ''
              : `${first.segment} t=${fmt(first.t, 2)}s at (${fmt(first.x)}, ${fmt(first.y)}, ${fmt(first.z)})`,
          overBudget,
        });
      }
    }
  }

  console.log(`== the match intro, ${planned} plans (${MAPS.length} maps, roster modes, every spawn) ==\n`);
  let failures = 0;
  for (const row of rows) {
    const p = row.plan;
    const parts = p.segments.map((s) => `${s.kind} ${fmt(s.seconds, 2)}s/${fmt(s.metres, 0)}m`);
    const verdict = row.hits === 0 && row.overBudget.length === 0 ? 'ok' : 'FAIL';
    if (verdict === 'FAIL') failures++;
    console.log(
      `${verdict.padEnd(4)} ${row.map.padEnd(8)} ${row.mode.padEnd(4)} ${row.spawn.padEnd(16)} ` +
        `${fmt(p.seconds, 2)}s of ${fmt(row.budget, 1)} (freeze ${fmt(row.freeze, 1)})  top ${fmt(p.top.y, 0)}m` +
        (p.loweredMetres > 0 ? ` (clamped ${fmt(p.loweredMetres, 0)}m)` : '') +
        `  dive ${fmt(p.diveMetres, 0)}m`
        + (p.entryMetres > 0 ? `  entered ${fmt(p.entryMetres, 1)}m out` : ''),
    );
    console.log(`     ${parts.join(' · ')}`);
    if (row.hits > 0) console.log(`     ${row.hits} sample(s) inside a collider; first: ${row.firstHit}`);
    for (const line of row.overBudget) console.log(`     over budget: ${line}`);
  }

  console.log('');
  if (failures > 0) {
    console.log(`INTRO CHECK FAILED — ${failures} of ${rows.length} plans clip a collider or overrun a budget.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `INTRO CHECK PASSED — ${rows.length} plans, no sample inside a collider at ${SAMPLE_STEP} m / r ${EYE_RADIUS} m, ` +
      `every plan its budget of ${fmt(TOP_HOLD_SECONDS, 1)} + ${fmt(DIVE_SECONDS, 1)} s landing on the spawn, ` +
      `the freeze the intro plus ${RETURN_SECONDS} + ${COUNTDOWN_SECONDS} s.`,
  );
}

main();
