#!/usr/bin/env node
/**
 * Rewrites src/shared/ai/BakedExposure.generated.ts: every map's exposure, worked out again.
 *
 *   npm run bake:analysis
 *
 * The work is in scripts/bake-analysis.test.mjs, which is also what `npm run check` runs to
 * confirm the table is current. It runs under Vitest because that is what reads the TypeScript,
 * so this file only sets the switch that turns the check into a write.
 */
import { spawnSync } from 'node:child_process';

const run = spawnSync('npx vitest run scripts/bake-analysis.test.mjs', {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, BAKE_ANALYSIS: '1' },
});
process.exit(run.status ?? 1);
