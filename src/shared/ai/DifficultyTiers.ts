/**
 * Difficulty tiers (brief S6.7).
 *
 * Four tiers vary reaction time, accuracy cone, convergence rate, push aggression and
 * peek frequency. **Health is not in this table and never will be.** A bot that takes
 * more bullets than its silhouette says it should is the single most-hated thing in bot
 * FPS design, and the way to make sure that never happens by accident is to leave the
 * number out of the only file that is allowed to differ per tier.
 *
 * Grenade usage is listed by S6.7 and belongs to M5, which is the milestone that has
 * grenades. It is absent rather than present-and-ignored.
 *
 * Every value here is a slider (S7). The `Record<keyof TierConfig, TunableMeta>` type is
 * what guarantees that: adding a field without metadata is a compile error.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { BotTier } from '../core/Vocabulary';
import type { TunableMeta } from '../player/MovementConfig';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface TierConfig {
  // -- reaction (S6.3): first valid LOS to first shot ----------------------
  reactionMin: number;
  reactionMax: number;

  // -- aim (S6.4) ---------------------------------------------------------
  /** Half-angle of the settled aim error, degrees. The steady-state accuracy. */
  aimConeDeg: number;
  /** Half-angle of the deliberate opening offset, degrees. The miss-first-burst rule. */
  firstBurstConeDeg: number;
  /** How long the opening offset is held before convergence begins, seconds. */
  firstBurstHold: number;
  /** Exponential convergence of the aim offset onto the target, per second. */
  convergeRate: number;
  /** How often the aim error picks a new wander target, seconds. */
  jitterPeriod: number;
  /** Fraction of the ideal lead applied to a moving target, 0..1. */
  leadFraction: number;
  /** Extra aim cone per m/s of target lateral speed, degrees. */
  trackingErrorDeg: number;
  /**
   * Range beyond which the aim cone starts to open, metres (M6).
   *
   * The M5 playtest reported that bots "feel too accurate at long distances", and the
   * reason is that a *constant angular* cone gets easier to shoot inside as the range
   * grows relative to how hard the shot actually is: a human at 40 m has worse angular
   * precision than at 10 m, not the same. Below this range nothing changes, so every M3-M5
   * close-quarters measurement still describes the same behaviour.
   */
  rangeErrorStart: number;
  /**
   * Degrees added to the aim cone per 10 m past `rangeErrorStart`.
   *
   * Roughly doubled after the M7 playtest, which reported bots as still too accurate down a
   * lane. The term exists because a *constant angular* cone gets easier to shoot inside as
   * range grows — the linear miss radius at 40 m is four times the radius at 10 m for the
   * same number of degrees — so a bot that felt fair in a room felt like a laser across a
   * yard. Nothing inside `rangeErrorStart` changes, so close quarters are untouched.
   */
  rangeErrorPerTenM: number;
  /** Yaw slew ceiling, degrees per second. A bot may not teleport its aim. */
  turnRateDeg: number;

  // -- trigger discipline -------------------------------------------------
  burstMin: number;
  burstMax: number;
  burstPauseMin: number;
  burstPauseMax: number;
  /** Longest range the bot will open fire at, metres. */
  engageRange: number;
  /** Range at or beyond which the bot aims down sights, metres. */
  adsRange: number;

  // -- tactics ------------------------------------------------------------
  /** Chance per tactical evaluation of pushing the target rather than holding, 0..1. */
  pushAggression: number;
  /** Peeks per second while holding cover. */
  peekRate: number;
  /** Seconds a peek lasts. */
  peekDuration: number;
  /** Chance per tactical evaluation of flanking rather than pushing head-on, 0..1. */
  flankChance: number;
  /** Fraction of engagement ticks spent strafing rather than planted, 0..1. */
  strafeBias: number;
  /** Seconds before a strafe reverses. */
  strafePeriod: number;
  /** Health fraction below which the bot breaks contact for cover. */
  coverHealthFraction: number;
  /** Seconds a lost contact stays worth investigating before the bot gives up. */
  memorySeconds: number;

  // -- grenades (S6.7, arriving with M5) ----------------------------------
  /**
   * Chance per grenade evaluation of actually throwing, 0..1. Zero disables the tier.
   *
   * S6.7 lists grenade usage as a tiered property and M3 deliberately left it out rather
   * than shipping a field nothing read. This is that field, now that there is something
   * to throw.
   */
  grenadeChance: number;
  /** Seconds between grenade evaluations for one bot. */
  grenadeCooldown: number;
  /**
   * Closest a bot will let its own grenade land, metres.
   *
   * The hard half of "bots must not grenade themselves" is the trajectory check in
   * `BotThrower`; this is the margin it checks against, and it is per tier because a
   * Recruit should be more cautious than a Veteran, not more reckless.
   */
  grenadeSafeRadius: number;
  /** Longest range a bot will throw, metres. Beyond it the arc is a guess. */
  grenadeRange: number;
}

export type TierTable = Record<BotTier, TierConfig>;

/**
 * What the player, the operator and the harness actually choose (playtest round 4, F1).
 *
 * A tier or `'MIX'`, and the second one is not a fifth tier — it is *the map's authored
 * spread*, which is what every match in this project has run since M3. Keeping it in the same
 * union as the four tiers is what lets one value travel from a menu option, an environment
 * variable or a CLI flag all the way to `BotDirector.populate` without anybody branching on
 * "did they pick a tier or did they leave it alone".
 */
export type BotDifficulty = BotTier | 'MIX';

/**
 * Perception, and everything else that is the same for every bot.
 *
 * Tiered values live above; these are properties of the *world*, not of skill, so a
 * Veteran and a Recruit share them. S6.3 fixes the vision cone and both hearing radii.
 */
export interface PerceptionConfig {
  /** Total field of view, degrees. S6.3 fixes this at 110. */
  visionConeDeg: number;
  /** Maximum sight range, metres. */
  visionRange: number;
  /** A target this close is noticed regardless of the cone — you feel someone behind you. */
  proximityRadius: number;
  /** Unsuppressed gunfire is heard this far, metres (S6.3). */
  gunfireHearing: number;
  /** Non-crouch footsteps are heard this far, metres (S6.3). */
  footstepHearing: number;
  /** Seconds a heard noise stays in the blackboard as an investigate target. */
  noiseMemory: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
export const BOT_TIERS = ['RECRUIT', 'REGULAR', 'HARDENED', 'VETERAN'] as const satisfies readonly BotTier[];

/** Every legal choice, in the order a picker should offer them. Easiest first, mix last. */
export const BOT_DIFFICULTIES: readonly BotDifficulty[] = [...BOT_TIERS, 'MIX'];

/**
 * A name each — what the picker's card and the debrief's mission card call it — and one line
 * each, for the menu and for `DEPLOY.md`.
 *
 * Here rather than in `client/ui/Menus.ts` because a difficulty that reads one way in the
 * front end and another way in the deployment guide is two descriptions of one table, and this
 * file is the table. Nothing here touches the DOM, so `shared/` still compiles without it.
 */
export const BOT_DIFFICULTY_NAMES: Readonly<Record<BotDifficulty, string>> = {
  RECRUIT: 'RECRUIT',
  REGULAR: 'REGULAR',
  HARDENED: 'HARDENED',
  VETERAN: 'VETERAN',
  MIX: 'MIXED',
};

export const BOT_DIFFICULTY_BLURBS: Readonly<Record<BotDifficulty, string>> = {
  RECRUIT: 'Slow to react, wide cone, never throws',
  REGULAR: 'The M3 baseline — the tier a mixed roster is mostly made of',
  HARDENED: 'Fast, accurate, pushes and flanks',
  VETERAN: 'Short controlled bursts, leads a moving target, grenades often',
  MIX: 'The authored spread of all four across the roster — the default',
};

/**
 * The shipped tiers.
 *
 * Reaction times span the 0.15-0.6 s band S6.3 specifies, ordered so Veteran is at the
 * fast end. The aim cones were chosen against measured hit rate at 10 m rather than by
 * feel — see the acceptance table in PLAN.md — because "accuracy cone" only means
 * something once you know what fraction of rounds it puts on a torso.
 *
 * **Re-measured against the bench, 2026-12-05** (bot AI plan, after S10). The hand-set cones
 * had stopped producing four difficulties: Regular and Hardened measured the same hit rate to
 * within the noise, and only Veteran was reliably its own tier. The five aim values below —
 * the cone, the opening offset and how long it is held, the error that grows with range and
 * where it starts — were re-derived so the four tiers measure as a ladder on the three team
 * deathmatch cells of block 1000: **13.2 / 17.2 / 24.5 / 33.5 per cent of rounds on target.**
 *
 * The opening offset is the part a player feels, so it is graded rather than scaled: a Recruit
 * throws the first burst away (11 degrees for half a second), a Regular is a little wide, a
 * Hardened is briefly wide, and a Veteran is essentially on target at once — 0.9 degrees for
 * 0.05 s, which is three ticks of a cone barely wider than the one it settles to. It is not
 * zero, and it may not be: the tier table's own test requires every tier to open wider than it
 * settles, because a bot that is accurate from the very first round kills a player who has not
 * yet heard it. What the brief asked for is that a Veteran no longer throws the burst away, and
 * three ticks of 0.9 degrees is that. What keeps that from being an aimbot is everything that is *not* in these five
 * values and did not move: a 0.15-0.22 s reaction, the tracking error on a moving target, the
 * recoil the weapon itself walks up, the burst length, and the fact that a bot shoots at where
 * it last *saw* you.
 *
 * **Nerve is a second ladder** (map 1 playtest). `coverHealthFraction` and `pushAggression`
 * used to start at 0.8 and 0.12, so a Recruit hid after one hit and three fights in four ended
 * with nobody dead. Every tier now holds until under half health and leans forward, and each
 * step up still holds longer and pushes harder than the one below it.
 */
export const DEFAULT_TIERS: TierTable = {
  RECRUIT: {
    reactionMin: 0.45,
    reactionMax: 0.6,
    aimConeDeg: 5.7,
    firstBurstConeDeg: 11.0,
    firstBurstHold: 0.5,
    convergeRate: 1.6,
    jitterPeriod: 0.34,
    leadFraction: 0.0,
    trackingErrorDeg: 0.5,
    rangeErrorStart: 10,
    rangeErrorPerTenM: 3.15,
    turnRateDeg: 200,
    burstMin: 2,
    burstMax: 4,
    burstPauseMin: 0.5,
    burstPauseMax: 1.0,
    engageRange: 34,
    adsRange: 16,
    pushAggression: 0.45,
    peekRate: 0.3,
    peekDuration: 0.7,
    flankChance: 0.05,
    strafeBias: 0.2,
    strafePeriod: 1.3,
    coverHealthFraction: 0.45,
    memorySeconds: 3.0,
    // A Recruit never throws. `EquipmentDef.minBotTier` gates *what* each tier may carry;
    // this gates whether it uses it at all, and the two together are S6.3's "gated by
    // difficulty tier".
    grenadeChance: 0,
    grenadeCooldown: 30,
    grenadeSafeRadius: 8.5,
    grenadeRange: 18,
  },
  REGULAR: {
    reactionMin: 0.32,
    reactionMax: 0.45,
    aimConeDeg: 3.3,
    firstBurstConeDeg: 7.0,
    firstBurstHold: 0.3,
    convergeRate: 2.6,
    jitterPeriod: 0.3,
    leadFraction: 0.25,
    trackingErrorDeg: 0.4,
    rangeErrorStart: 16,
    rangeErrorPerTenM: 1.8,
    turnRateDeg: 280,
    burstMin: 3,
    burstMax: 5,
    burstPauseMin: 0.38,
    burstPauseMax: 0.75,
    engageRange: 40,
    adsRange: 14,
    pushAggression: 0.55,
    peekRate: 0.5,
    peekDuration: 0.8,
    flankChance: 0.15,
    strafeBias: 0.4,
    strafePeriod: 1.1,
    coverHealthFraction: 0.4,
    memorySeconds: 4.0,
    grenadeChance: 0.35,
    grenadeCooldown: 22,
    grenadeSafeRadius: 8.0,
    grenadeRange: 20,
  },
  HARDENED: {
    reactionMin: 0.22,
    reactionMax: 0.32,
    aimConeDeg: 1.3,
    firstBurstConeDeg: 1.5,
    firstBurstHold: 0.1,
    convergeRate: 5.5,
    jitterPeriod: 0.26,
    leadFraction: 0.55,
    trackingErrorDeg: 0.2,
    rangeErrorStart: 26,
    rangeErrorPerTenM: 0.6,
    turnRateDeg: 380,
    burstMin: 4,
    burstMax: 6,
    burstPauseMin: 0.28,
    burstPauseMax: 0.55,
    engageRange: 44,
    adsRange: 12,
    pushAggression: 0.6,
    peekRate: 0.75,
    peekDuration: 0.9,
    flankChance: 0.28,
    strafeBias: 0.6,
    strafePeriod: 0.95,
    coverHealthFraction: 0.35,
    memorySeconds: 5.0,
    grenadeChance: 0.55,
    grenadeCooldown: 16,
    grenadeSafeRadius: 7.5,
    grenadeRange: 24,
  },
  VETERAN: {
    reactionMin: 0.15,
    reactionMax: 0.22,
    aimConeDeg: 0.6,
    firstBurstConeDeg: 0.9,
    firstBurstHold: 0.05,
    convergeRate: 9.0,
    jitterPeriod: 0.22,
    leadFraction: 0.8,
    trackingErrorDeg: 0.04,
    rangeErrorStart: 30,
    rangeErrorPerTenM: 0.1,
    turnRateDeg: 480,
    // Short, controlled bursts. Measured hit rate was *lower* than Hardened at 5-9 rounds
    // because the weapon's own recoil walks off target inside a long burst — a disciplined
    // shooter fires fewer rounds, not more, and Veteran's edge is the cone and the
    // convergence rate rather than volume of fire. See PLAN.md.
    burstMin: 3,
    burstMax: 5,
    burstPauseMin: 0.18,
    burstPauseMax: 0.34,
    // Also pulled in from 52 m: rounds sent at the far end of the room are rounds that
    // miss, and they dragged the tier's hit rate below Hardened's.
    engageRange: 46,
    adsRange: 10,
    pushAggression: 0.65,
    peekRate: 1.0,
    peekDuration: 1.0,
    flankChance: 0.4,
    strafeBias: 0.75,
    strafePeriod: 0.8,
    coverHealthFraction: 0.3,
    memorySeconds: 6.0,
    grenadeChance: 0.75,
    grenadeCooldown: 12,
    grenadeSafeRadius: 7.0,
    grenadeRange: 28,
  },
};

export const TIER_TUNABLES: Readonly<Record<keyof TierConfig, TunableMeta>> = {
  reactionMin: { label: 'Reaction min', group: 'Reaction', min: 0.05, max: 1.2, step: 0.01, unit: 's' },
  reactionMax: { label: 'Reaction max', group: 'Reaction', min: 0.05, max: 1.5, step: 0.01, unit: 's' },

  aimConeDeg: { label: 'Aim cone', group: 'Aim', min: 0.1, max: 10, step: 0.05, unit: '°' },
  firstBurstConeDeg: { label: 'First-burst cone', group: 'Aim', min: 0, max: 16, step: 0.1, unit: '°' },
  firstBurstHold: { label: 'First-burst hold', group: 'Aim', min: 0, max: 1.2, step: 0.01, unit: 's' },
  convergeRate: { label: 'Converge rate', group: 'Aim', min: 0.2, max: 16, step: 0.1, unit: '/s' },
  jitterPeriod: { label: 'Jitter period', group: 'Aim', min: 0.05, max: 1, step: 0.01, unit: 's' },
  leadFraction: { label: 'Lead fraction', group: 'Aim', min: 0, max: 1.5, step: 0.01, unit: 'x' },
  trackingErrorDeg: { label: 'Tracking error', group: 'Aim', min: 0, max: 2, step: 0.01, unit: '°' },
  rangeErrorStart: { label: 'Range error from', group: 'Aim', min: 0, max: 60, step: 0.5, unit: 'm' },
  rangeErrorPerTenM: { label: 'Range error /10m', group: 'Aim', min: 0, max: 8, step: 0.05, unit: '°' },
  turnRateDeg: { label: 'Turn rate', group: 'Aim', min: 60, max: 900, step: 10, unit: '°/s' },

  burstMin: { label: 'Burst min', group: 'Trigger', min: 1, max: 30, step: 1, unit: '' },
  burstMax: { label: 'Burst max', group: 'Trigger', min: 1, max: 30, step: 1, unit: '' },
  burstPauseMin: { label: 'Pause min', group: 'Trigger', min: 0.05, max: 2, step: 0.01, unit: 's' },
  burstPauseMax: { label: 'Pause max', group: 'Trigger', min: 0.05, max: 3, step: 0.01, unit: 's' },
  engageRange: { label: 'Engage range', group: 'Trigger', min: 5, max: 80, step: 1, unit: 'm' },
  adsRange: { label: 'ADS beyond', group: 'Trigger', min: 0, max: 60, step: 0.5, unit: 'm' },

  pushAggression: { label: 'Push', group: 'Tactics', min: 0, max: 1, step: 0.01, unit: 'x' },
  peekRate: { label: 'Peek rate', group: 'Tactics', min: 0, max: 3, step: 0.05, unit: '/s' },
  peekDuration: { label: 'Peek length', group: 'Tactics', min: 0.1, max: 3, step: 0.05, unit: 's' },
  flankChance: { label: 'Flank', group: 'Tactics', min: 0, max: 1, step: 0.01, unit: 'x' },
  strafeBias: { label: 'Strafe bias', group: 'Tactics', min: 0, max: 1, step: 0.01, unit: 'x' },
  strafePeriod: { label: 'Strafe period', group: 'Tactics', min: 0.2, max: 3, step: 0.05, unit: 's' },
  coverHealthFraction: { label: 'Break at HP', group: 'Tactics', min: 0, max: 1, step: 0.01, unit: 'x' },
  memorySeconds: { label: 'Memory', group: 'Tactics', min: 0.5, max: 15, step: 0.1, unit: 's' },

  grenadeChance: { label: 'Throw chance', group: 'Grenades', min: 0, max: 1, step: 0.01, unit: 'x' },
  grenadeCooldown: { label: 'Throw cooldown', group: 'Grenades', min: 2, max: 60, step: 0.5, unit: 's' },
  grenadeSafeRadius: { label: 'Self-safe radius', group: 'Grenades', min: 3, max: 20, step: 0.1, unit: 'm' },
  grenadeRange: { label: 'Throw range', group: 'Grenades', min: 4, max: 45, step: 0.5, unit: 'm' },
};

export const TIER_CONFIG_KEYS = Object.keys(DEFAULT_TIERS.REGULAR) as Array<keyof TierConfig>;

export const DEFAULT_PERCEPTION: PerceptionConfig = {
  visionConeDeg: 110,
  visionRange: 60,
  proximityRadius: 3.2,
  gunfireHearing: 40,
  footstepHearing: 12,
  noiseMemory: 6,
};

export const PERCEPTION_TUNABLES: Readonly<Record<keyof PerceptionConfig, TunableMeta>> = {
  visionConeDeg: { label: 'Vision cone', group: 'Vision', min: 30, max: 360, step: 1, unit: '°' },
  visionRange: { label: 'Vision range', group: 'Vision', min: 5, max: 120, step: 1, unit: 'm' },
  proximityRadius: { label: 'Proximity', group: 'Vision', min: 0, max: 10, step: 0.1, unit: 'm' },
  gunfireHearing: { label: 'Gunfire', group: 'Hearing', min: 0, max: 90, step: 1, unit: 'm' },
  footstepHearing: { label: 'Footsteps', group: 'Hearing', min: 0, max: 40, step: 0.5, unit: 'm' },
  noiseMemory: { label: 'Noise memory', group: 'Hearing', min: 0.5, max: 20, step: 0.5, unit: 's' },
};

export const PERCEPTION_CONFIG_KEYS = Object.keys(DEFAULT_PERCEPTION) as Array<keyof PerceptionConfig>;
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * The tiers a match is dealt from, for one difficulty choice.
 *
 * `MIX` is the authored spread; a named tier is a one-entry mix, which `dealTiers` then cycles
 * to fill both sides. It used to ignore the choice and hand back the authored spread
 * whenever the choice was `'MIX'`, which until this session it always was.
 *
 * `authoredMix` is `MapEntry.tierMix` at every call site. It is passed rather than imported so
 * this stays a pure function of its arguments and `shared/ai/` keeps not knowing about the mode
 * registry.
 */
export function tiersFor(
  difficulty: BotDifficulty,
  authoredMix: readonly BotTier[],
): readonly BotTier[] {
  return difficulty === 'MIX' ? authoredMix : [difficulty];
}

/** Whether a string off the environment, a save or a command line names a difficulty. */
export function isBotDifficulty(raw: string): raw is BotDifficulty {
  return (BOT_DIFFICULTIES as readonly string[]).includes(raw);
}

export function cloneTierTable(src: TierTable): TierTable {
  return {
    RECRUIT: { ...src.RECRUIT },
    REGULAR: { ...src.REGULAR },
    HARDENED: { ...src.HARDENED },
    VETERAN: { ...src.VETERAN },
  };
}

/** Serialise the whole table back out as pasteable source (COPY CONFIG). */
export function tierTableToSource(table: TierTable): string {
  const lines: string[] = ['export const DEFAULT_TIERS: TierTable = {'];
  for (const tier of BOT_TIERS) {
    lines.push(`  ${tier}: {`);
    appendTierValues(lines, table[tier]);
    lines.push('  },');
  }
  lines.push('};');
  return lines.join('\n');
}

export function perceptionConfigToSource(cfg: PerceptionConfig): string {
  const lines = ['export const DEFAULT_PERCEPTION: PerceptionConfig = {'];
  for (const key of PERCEPTION_CONFIG_KEYS) {
    lines.push(`  ${key}: ${roundForSource(cfg[key])},`);
  }
  lines.push('};');
  return lines.join('\n');
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * One tier's values, in declaration order, with a blank line between slider groups.
 *
 * The groups are the panel's own, so a pasted table reads the way the panel is laid out
 * rather than as thirty-one flat lines.
 */
function appendTierValues(lines: string[], cfg: TierConfig): void {
  let lastGroup = '';
  for (const key of TIER_CONFIG_KEYS) {
    const group = TIER_TUNABLES[key].group;
    if (group !== lastGroup) {
      if (lastGroup !== '') lines.push('');
      lastGroup = group;
    }
    lines.push(`    ${key}: ${roundForSource(cfg[key])},`);
  }
}

/**
 * Four decimal places, so a dragged slider pastes as a number somebody would have typed.
 *
 * Both serialisers round the same way; the figure is a tuning value and not a measurement,
 * and seventeen digits of it in a source file is noise that hides the edit.
 */
function roundForSource(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}
//#endregion
