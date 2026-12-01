#!/usr/bin/env node
/**
 * The offline tier tuner (bot AI plan, S10; brief in `Claude outputs/bot-ai/S10-BRIEF.md`).
 *
 *   node scripts/tune-tiers.mjs run <outDir> [--hours 8] [--seed 7] [--matches 6]
 *   node scripts/tune-tiers.mjs score <bench.json>
 *   node scripts/tune-tiers.mjs judge <outDir> [--matches 10]
 *
 * It perturbs `TierConfig` values, scores each candidate by running the bench's own cells, and
 * keeps the best. **The score is distance from targets, never win rate**: two bots tuned to beat
 * each other are not fun, and a win-rate score is also satisfied by making both sides worse.
 *
 * Three things make hill climbing honest here, and all three were measured first:
 *  - the harness is bit-reproducible, so a score is a property of the candidate and not a sample;
 *  - seed blocks differ by about four points of `cross%`, so the search sees one block and the
 *    verdict is taken on blocks it never saw;
 *  - a candidate costs about a hundred seconds, so this is an overnight job that checkpoints
 *    after every candidate and can be resumed from its trail.
 *
 * Nothing here learns at run time, nothing writes to `src/`, and the output is a table a human
 * reads and pastes if they like it. `--tiers` on the headless harness is the only door it uses.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CELLS, runCell } from './tactics-bench.mjs';
import {
  cloneTable,
  GAP_FLOOR,
  improves,
  makeRng,
  perturb,
  readGame,
  scoreRows,
  tableToSource,
  targetsFromRows,
  tierGaps,
  TRAINING_CELLS,
  TRAINING_SEED,
  HELD_OUT_SEEDS,
  START_SCALE,
  PATIENCE,
  STOP_AFTER,
  TIERS,
} from './tune-tiers-core.mjs';

// ---------------------------------------------------------------------------------------------
// The search space, read out of the game rather than restated here
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// Measuring a candidate
// ---------------------------------------------------------------------------------------------

function cellsFor(ids) {
  return CELLS.filter((cell) => ids.includes(cell.id));
}

/** Run the chosen cells and return their rows. The table reaches the harness as a file. */
function measure(table, dir, seed, matches, cellIds) {
  const file = path.join(dir, 'candidate.json');
  fs.writeFileSync(file, JSON.stringify(table, null, 2));
  const rows = [];
  for (const cell of cellsFor(cellIds)) {
    const { row } = runCell(cell, seed, matches, file);
    rows.push(row);
  }
  return rows;
}

function buildServer() {
  const build = spawnSync('npm run build:server', { encoding: 'utf8', shell: true });
  if (build.status !== 0) throw new Error(`build:server failed\n${build.stdout}\n${build.stderr}`);
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

function tunableKeysFor(tunables) {
  return Object.keys(tunables);
}

function run(dir, options) {
  fs.mkdirSync(dir, { recursive: true });
  buildServer();
  const { tunables, defaults } = readGame();
  const keys = tunableKeysFor(tunables);

  const trailPath = path.join(dir, 'trail.jsonl');
  const incumbent = cloneTable(defaults);
  const baseRows = measure(incumbent, dir, TRAINING_SEED, options.matches, TRAINING_CELLS);
  const targets = targetsFromRows(baseRows);
  let best = { table: incumbent, ...scoreRows(baseRows, targets) };
  fs.writeFileSync(
    path.join(dir, 'incumbent.json'),
    JSON.stringify({ table: incumbent, score: best.score, terms: best.terms, targets }, null, 2),
  );
  console.log(`incumbent score ${best.score} over ${TRAINING_CELLS.length} cells`);
  for (const { from, to, gap } of tierGaps(baseRows)) {
    console.log(`  gap ${from} -> ${to}: ${gap === null ? 'n/a' : gap.toFixed(2)} (floor ${GAP_FLOOR})`);
  }

  const rng = makeRng(options.seed);
  const deadline = Date.now() + options.hours * 3600_000;
  let scale = START_SCALE;
  let since = 0;
  let tried = 0;
  let tierAt = 0;

  while (Date.now() < deadline) {
    const tier = TIERS[tierAt % TIERS.length];
    const candidate = perturb(best.table, tier, tunables, keys, rng, scale);
    if (candidate.moved.length === 0) continue;
    tried++;
    const rows = measure(candidate.table, dir, TRAINING_SEED, options.matches, TRAINING_CELLS);
    const scored = scoreRows(rows, targets);
    const kept = improves(scored.score, best.score);
    fs.appendFileSync(
      trailPath,
      `${JSON.stringify({ tried, tier, scale, score: scored.score, kept, moved: candidate.moved })}\n`,
    );
    console.log(
      `${tried}: ${tier} scale ${scale} score ${scored.score} ` +
        `${kept ? 'KEPT' : 'no'} (${candidate.moved.map((m) => `${m.key} ${m.was}->${m.now}`).join(', ')})`,
    );
    if (kept) {
      best = { table: candidate.table, ...scored };
      fs.writeFileSync(path.join(dir, 'best.json'), JSON.stringify({ score: best.score, table: best.table }, null, 2));
      since = 0;
      tierAt++;
      continue;
    }
    since++;
    if (since < PATIENCE) continue;
    since = 0;
    tierAt++;
    if (scale > 1) scale = Math.max(1, Math.floor(scale / 2));
    else if (tried > STOP_AFTER) break;
  }

  fs.writeFileSync(path.join(dir, 'best.json'), JSON.stringify({ score: best.score, table: best.table }, null, 2));
  writeTable(dir, best.table);
  console.log(`\n${tried} candidates; best score ${best.score}; wrote ${dir}`);
}


function writeTable(dir, table) {
  fs.writeFileSync(path.join(dir, 'tiers.ts.txt'), tableToSource(table));
}

/**
 * Re-measure the winner on the blocks the search never saw, and say whether it held up.
 *
 * A candidate whose held-out score is worse than the incumbent's held-out score is a failure
 * however good its training score, and that is the sentence this subcommand exists to print.
 */
function judge(dir, options) {
  buildServer();
  const { defaults } = readGame();
  const best = JSON.parse(fs.readFileSync(path.join(dir, 'best.json'), 'utf8'));
  const incumbentPath = path.join(dir, 'incumbent.json');
  const targets = JSON.parse(fs.readFileSync(incumbentPath, 'utf8')).targets;
  const report = [];
  for (const seed of HELD_OUT_SEEDS) {
    const was = scoreRows(measure(cloneTable(defaults), dir, seed, options.matches, TRAINING_CELLS), targets);
    const now = scoreRows(measure(best.table, dir, seed, options.matches, TRAINING_CELLS), targets);
    report.push({ seed, incumbent: was.score, candidate: now.score, better: now.score < was.score });
    console.log(
      `block ${seed}: incumbent ${was.score} -> candidate ${now.score} ` +
        `${now.score < was.score ? 'better' : 'WORSE'}`,
    );
  }
  const held = report.every((r) => r.better);
  fs.writeFileSync(path.join(dir, 'judge.json'), JSON.stringify({ trainingScore: best.score, report, held }, null, 2));
  console.log(held ? '\nheld up on both blocks' : '\nFITTED TO THE SEEDS: not recommended for pasting');
}

// ---------------------------------------------------------------------------------------------

const asProgram = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (asProgram) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (name, fallback) => {
    const i = rest.indexOf(name);
    return i >= 0 ? Number(rest[i + 1]) : fallback;
  };
  const options = {
    hours: flag('--hours', 8),
    seed: flag('--seed', 7),
    matches: flag('--matches', 6),
  };
  if (cmd === 'run' && rest[0] !== undefined) run(rest[0], options);
  else if (cmd === 'judge' && rest[0] !== undefined) judge(rest[0], { matches: flag('--matches', 10) });
  else if (cmd === 'score' && rest[0] !== undefined) {
    const parsed = JSON.parse(fs.readFileSync(rest[0], 'utf8'));
    const rows = parsed.cells.map((c) => c.row).filter((r) => TRAINING_CELLS.includes(r.id));
    const scored = scoreRows(rows, targetsFromRows(rows));
    console.log(`score ${scored.score} (against its own numbers, so only the gaps can be non-zero)`);
    for (const { from, to, gap } of tierGaps(rows)) {
      console.log(`  gap ${from} -> ${to}: ${gap === null ? 'n/a' : gap.toFixed(2)}`);
    }
  } else {
    console.error(
      'usage: tune-tiers.mjs run <outDir> [--hours 8] [--seed 7] [--matches 6]\n' +
        '       tune-tiers.mjs judge <outDir> [--matches 10]\n' +
        '       tune-tiers.mjs score <bench.json>',
    );
    process.exit(2);
  }
}
