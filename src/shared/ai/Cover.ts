/**
 * Cover points, validated and scored (brief S6.5).
 *
 * The map authors candidate positions; this decides which of them are real. Two filters
 * run once at load and never again: the navmesh must say a bot can stand there, and the
 * point must be inside the world at all. Everything left goes in the index.
 *
 * The scoring pass is where the actual definition of cover lives, and it is not "near an
 * object": **a cover point is cover only if the threat cannot see the body that would be
 * standing in it.** That is one raycast per candidate, from the threat's eye to the pose
 * the bot would adopt — crouched for low cover, standing for high — and a candidate whose
 * line is clear is discarded no matter how close to a crate it is. It is the only test
 * that cannot be fooled by geometry the map author did not think about.
 *
 * Occupancy is tracked so two bots do not pile into the same 0.6 m spot, which is the
 * single most obvious tell that cover selection is per-bot and blind.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { NavGrid } from '../world/Navmesh';
import type { CoverPoint } from '../world/maps/types';
import type { Perception } from './Perception';
import { simCos, simSin } from '../core/SimMath';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface CoverSlot {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Radians. The direction the cover protects from. */
  readonly facingYaw: number;
  readonly height: CoverPoint['height'];
  /** Navmesh cell, so pathing can be asked for it directly. */
  readonly cellIndex: number;
  /** Entity id of the bot that has claimed this slot, or -1. */
  occupantId: number;
  /**
   * Which way a bot in this slot has to lean to see the threat it was chosen against: +1, -1,
   * or 0 for over the top of low cover and for a slot nobody has asked about.
   *
   * Written by `canPeekFrom`, which is to say by `selectFiring` — the one caller that asks
   * whether a slot can be fought from. It is the answer to "which side", and before this
   * repair the answer was thrown away: the slot was accepted because **a** side had a line and
   * the bot then leaned whichever way it happened to be strafing, which on half the slots is
   * the blind side of the cover.
   */
  peekSide: number;
}

/**
 * Where derived cover goes (S5c-B).
 *
 * `MapAnalysis` finds cover by walking the map and asking the walls, and hands what it finds
 * here. A narrow door rather than the whole index: the analysis has no business claiming slots
 * or scoring them, and a test of the scan needs nothing but a list.
 */
export interface CoverSink {
  /** Take a slot, or refuse it as too near another. True when it was taken. */
  add(
    x: number,
    y: number,
    z: number,
    facingYaw: number,
    height: CoverPoint['height'],
    cellIndex: number,
  ): boolean;
  /** How many derived slots are in, so a caller knows when to stop looking. */
  readonly derived: number;
}

/**
 * One `selectFiring` question, as a record the caller owns and refills (S5).
 *
 * Eleven arguments is not a signature. The brain holds one of these and writes into it every
 * time it asks, so asking costs no allocation on a tick path (R5).
 */
export interface FiringQuery {
  /** The bot asking, so its own claim does not count against it. */
  botId: number;
  /** Where the bot is standing. */
  x: number;
  y: number;
  z: number;
  /** Where the bot believes the threat is. */
  tx: number;
  ty: number;
  tz: number;
  /** How far the bot will walk for a slot, metres. */
  maxRange: number;
  /** Where the bot's weapon wants to fight from, metres. */
  preferredRange: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Torso height a bot presents while using low cover (crouched) and high cover. */
const CROUCH_TORSO = 0.77;
const STAND_TORSO = 1.26;

/** Candidates scored per evaluation. Bounds the raycast spike on one tick. */
const MAX_SCORED = 16;

/**
 * Derived cover a map may add to what its author placed (S5c-B).
 *
 * The cap is the point: a bot does not need every wall in the map indexed, it needs enough
 * choices that two bots are not sent to the same crate, and `gatherNearest` walks the whole
 * list on every request. It is what Foundry was tuned with, which is roughly one slot per ten
 * square metres of its walkable ground, and it is the floor as well as the default.
 */
const MAX_DERIVED = 260;

/**
 * Walkable ground a derived slot is worth, square metres, for a map that asks to spread.
 *
 * Taken from the density the cap already gave Foundry rather than chosen: spreading the scan
 * over a map three times the size without raising the cap only makes the slots three times
 * further apart, which is worse than not spreading at all.
 */
const DERIVED_AREA = 10;

/** And a ceiling, because `gatherNearest` is linear in the list on every request. */
const MAX_DERIVED_SPREAD = 1200;

/**
 * How many derived slots a map of this much walkable ground keeps.
 *
 * `spread` false is `MAX_DERIVED` whatever the map's size, which is what every hand-built map
 * is tuned against.
 */
export function derivedCapFor(nav: NavGrid, spread: boolean): number {
  if (!spread) return MAX_DERIVED;
  let walkable = 0;
  for (let n = 0; n < nav.cellCount; n++) if (nav.isWalkable(n)) walkable++;
  const area = walkable * nav.cellSize * nav.cellSize;
  return Math.min(MAX_DERIVED_SPREAD, Math.max(MAX_DERIVED, Math.round(area / DERIVED_AREA)));
}

/** How square a slot has to be to the threat to count as cover against it, as a dot product. */
const MIN_FACING = 0.15;

/** How far a derived slot keeps from an authored one, and from another derived one, metres. */
const AUTHORED_SKIRT = 1.2;
const DERIVED_SKIRT = 1.5;

/** Eye height a bot shoots from while leaning out of cover, metres (S5). */
const PEEK_EYE = 1.55;

/**
 * How far along the cover's face the peek line is tested, metres (S5).
 *
 * Short of a full step on purpose. `addCoverWish` leans the bot out as a wish, not to a mark, so
 * where it ends up is the movement's answer and not a number this file knows; a line taken at
 * the very edge of the cover would accept slots the bot shoots the crate from while it is still
 * on its way out.
 */
const PEEK_REACH = 0.9;

/** A firing slot nearer the threat than this is a place to hide, not one to fight from (S5). */
const MIN_FIRING_THREAT_DIST = 6;

/** Range preference for a firing slot: where it saturates, and what a metre off it costs (S5). */
const FIRING_RANGE_CAP = 18;
const FIRING_RANGE_WEIGHT = 0.4;

/**
 * Vertical reach, metres. A cover point further above or below the bot than this is on
 * another level and is not "two metres away" however close it looks from overhead — the
 * grey-box pit floor and the alcove shelf are both within a metre of open floor in plan.
 */
const MAX_HEIGHT_DELTA = 1.6;
//#endregion

// ====================================== CLASS CoverIndex ====================================== \\
//#region Class CoverIndex
export class CoverIndex {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly slots: CoverSlot[] = [];
  /** Authored points the navmesh rejected. Reported at load so bad data is visible. */
  readonly rejected: number;

  /**
   * The threat one `select` call is hiding from.
   *
   * On the instance between `select` and the per-candidate scorer it calls, rather than passed
   * as three more arguments: a scorer that already takes a slot, a distance and a perception
   * has no room for a position as well.
   */
  private threatX = 0;
  private threatY = 0;
  private threatZ = 0;

  /**
   * The nearest few slots one `gatherNearest` call found, and the furthest of them.
   *
   * On the instance and not at module level, so two `CoverIndex`es in one process cannot read
   * each other's candidates — the same rule `world/Raycaster` keeps for its ray and
   * `equipment/SmokeField` for its sight line, and the reason all three now answer the
   * question the same way (BACKLOG #20, settled 2026-11-21). There is no live defect either
   * way: the arrays are filled by `gatherNearest` and read by `select`, both inside one
   * synchronous call. What they are is state that spans two calls, which is exactly what the
   * other two files decided belongs on an instance.
   *
   * Sixteen ints and sixteen doubles per index, of which a match has one.
   */
  private readonly candidateIndex = new Int32Array(MAX_SCORED);
  private readonly candidateDist = new Float64Array(MAX_SCORED);
  private worstDist = -Infinity;
  private worstAt = -1;
  /** Derived slots this map keeps, from `derivedCapFor`. */
  private readonly maxDerived: number;

  /** Slots the map author placed. Everything from here on was derived (S5c-B). */
  private readonly authoredCount: number;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(points: readonly CoverPoint[], nav: NavGrid, maxDerived = MAX_DERIVED) {
    this.maxDerived = maxDerived;
    let rejected = 0;
    for (const p of points) {
      // By height, not just in plan: Foundry's catwalk railings are cover four metres
      // above cover that is also authored on the floor below them, and a lookup that only
      // knows where a point is in plan would silently move one onto the other.
      const cell = nav.cellAtY(p.position.x, p.position.y, p.position.z);
      if (cell < 0) {
        rejected++;
        continue;
      }
      this.slots.push({
        x: nav.pointX(cell),
        y: nav.heightAt(cell),
        z: nav.pointZ(cell),
        facingYaw: p.facingYaw,
        height: p.height,
        cellIndex: cell,
        occupantId: -1,
        peekSide: 0,
      });
    }
    this.rejected = rejected;
    this.authoredCount = this.slots.length;
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  get count(): number {
    return this.slots.length;
  }

  get occupiedCount(): number {
    let n = 0;
    for (const s of this.slots) if (s.occupantId >= 0) n++;
    return n;
  }

  /** Drop every claim held by one bot. Called on death, respawn and state change. */
  release(occupantId: number): void {
    for (const slot of this.slots) {
      if (slot.occupantId === occupantId) slot.occupantId = -1;
    }
  }

  /** Derived slots held, of `maxDerived` (S5c-B). */
  get derived(): number {
    return this.slots.length - this.authoredCount;
  }

  /**
   * Take a slot the map analysis derived from a wall, at the end of the list (S5c-B).
   *
   * **At the end** is the contract: a bot in cover holds an index, and S5's commitment holds it
   * for seconds, so nothing already in the list may move. Authored points keep their indices
   * and keep coming first.
   *
   * Refused when the cap is reached or another slot is already covering that spot — a metre and
   * a fifth from an authored one, a metre and a half from another derived one. Height is part
   * of the question: a catwalk and the floor under it are two places, not one.
   */
  add(
    x: number,
    y: number,
    z: number,
    facingYaw: number,
    height: CoverPoint['height'],
    cellIndex: number,
  ): boolean {
    if (this.derived >= this.maxDerived) return false;
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot === undefined) continue;
      if (Math.abs(slot.y - y) > MAX_HEIGHT_DELTA) continue;
      const skirt = i < this.authoredCount ? AUTHORED_SKIRT : DERIVED_SKIRT;
      if (Math.hypot(slot.x - x, slot.z - z) < skirt) return false;
    }
    this.slots.push({ x, y, z, facingYaw, height, cellIndex, occupantId: -1, peekSide: 0 });
    return true;
  }

  claim(slotIndex: number, occupantId: number): void {
    const slot = this.slots[slotIndex];
    if (slot === undefined) return;
    this.release(occupantId);
    slot.occupantId = occupantId;
  }

  releaseAll(): void {
    for (const slot of this.slots) slot.occupantId = -1;
  }

  /**
   * Best cover slot for a bot at `(x, y, z)` hiding from a threat at `(tx, ty, tz)`, or
   * -1 when nothing within `maxRange` actually breaks the line.
   *
   * Nearest candidates are scored first and the rest are not scored at all — a bot does
   * not need the globally optimal piece of cover, it needs a good one this tick.
   */
  select(
    botId: number,
    x: number,
    y: number,
    z: number,
    tx: number,
    ty: number,
    tz: number,
    maxRange: number,
    perception: Perception,
  ): number {
    const nearest = this.gatherNearest(botId, x, y, z, maxRange);
    if (nearest === 0) return -1;

    this.threatX = tx;
    this.threatY = ty;
    this.threatZ = tz;

    let best = -1;
    let bestScore = -Infinity;

    for (let k = 0; k < nearest; k++) {
      const index = this.candidateIndex[k] ?? -1;
      const slot = this.slots[index];
      if (slot === undefined) continue;
      const score = this.scoreAgainstThreat(slot, this.candidateDist[k] ?? 0, perception);
      if (score <= bestScore) continue;
      bestScore = score;
      best = index;
    }

    return best;
  }

  /**
   * Best slot a bot can **fight** from, or -1 (S5).
   *
   * Cover you cannot shoot from is a corner to hide in, and `select` will happily hand one
   * over: it asks whether the threat is hidden and nothing else. This asks for three things
   * more — that the slot is far enough from the threat to be worth holding, that leaning out
   * of it can see the threat, and that it sits near where this weapon wants to fight.
   *
   * The cheap refusals run first. A candidate costs one raycast to reject as not-cover and up
   * to three more to reject as not-shootable-from, so the order of these lines is the budget.
   */
  selectFiring(query: FiringQuery, perception: Perception): number {
    const nearest = this.gatherNearest(query.botId, query.x, query.y, query.z, query.maxRange);
    if (nearest === 0) return -1;

    this.threatX = query.tx;
    this.threatY = query.ty;
    this.threatZ = query.tz;
    const want = Math.min(query.preferredRange, FIRING_RANGE_CAP);

    let best = -1;
    let bestScore = -Infinity;

    for (let k = 0; k < nearest; k++) {
      const index = this.candidateIndex[k] ?? -1;
      const slot = this.slots[index];
      if (slot === undefined) continue;
      const threatDist = Math.hypot(this.threatX - slot.x, this.threatZ - slot.z);
      if (threatDist < MIN_FIRING_THREAT_DIST) continue;
      const cover = this.scoreAgainstThreat(slot, this.candidateDist[k] ?? 0, perception);
      if (cover === -Infinity) continue;
      if (!this.canPeekFrom(index, slot, perception)) continue;
      const score = cover - FIRING_RANGE_WEIGHT * Math.abs(threatDist - want);
      if (score <= bestScore) continue;
      bestScore = score;
      best = index;
    }

    return best;
  }

  /**
   * Would this slot hide the bot from a threat over there? (S5)
   *
   * The same question `scoreAgainstThreat` asks of a candidate, asked of a slot a bot is
   * already in: cover is only cover against the threat it was chosen against, so a bot whose
   * target has walked around the crate is not in cover any more and should not sit there.
   */
  protects(slotIndex: number, tx: number, ty: number, tz: number, perception: Perception): boolean {
    const slot = this.slots[slotIndex];
    if (slot === undefined) return false;
    return this.protectsSlot(slot, tx, ty, tz, perception);
  }

  /**
   * A position beside `slot` from which the threat *can* be seen — the peek.
   *
   * Cover you cannot shoot from is a corner to hide in, and a bot that only hides is not
   * worth fighting. The peek offset is lateral, along the cover's own face, so leaning out
   * puts the bot at the edge of the object rather than in front of it.
   */
  peekOffsetX(slotIndex: number, side: number): number {
    const slot = this.slots[slotIndex];
    if (slot === undefined) return 0;
    return simCos(slot.facingYaw) * side;
  }

  peekOffsetZ(slotIndex: number, side: number): number {
    const slot = this.slots[slotIndex];
    if (slot === undefined) return 0;
    return -simSin(slot.facingYaw) * side;
  }

  /**
   * The side this slot was last found to have a line on: +1, -1, or 0 for neither.
   *
   * Zero means "nobody asked, or the line was over the top", and the caller keeps whatever it
   * was doing. It is a memory of the last `selectFiring`, not a fresh question: asking again
   * would be a raycast per tick per bot in cover, and a remembered side that has gone stale is
   * no worse than the arbitrary one this replaces.
   */
  peekSide(slotIndex: number): number {
    return this.slots[slotIndex]?.peekSide ?? 0;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * Nearest free slots within range, unsorted beyond "these are the closest few".
   *
   * Four filters and nothing else: a slot somebody else has claimed, one on another level, one
   * out of range, and then whether this one is near enough to displace what is already held.
   */
  private gatherNearest(botId: number, x: number, y: number, z: number, maxRange: number): number {
    let count = 0;
    this.worstDist = Infinity;
    this.worstAt = -1;

    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot === undefined) continue;
      if (slot.occupantId >= 0 && slot.occupantId !== botId) continue;
      if (Math.abs(slot.y - y) > MAX_HEIGHT_DELTA) continue;
      const dist = Math.hypot(slot.x - x, slot.z - z);
      if (dist > maxRange) continue;
      count = this.offerCandidate(i, dist, count);
    }
    return count;
  }

  /**
   * What this candidate is worth to a bot `myDist` away from it, or `-Infinity` for one that
   * is not cover at all.
   *
   * Three refusals and then an arithmetic preference. The refusals are the rules: a slot has
   * to be far enough from the threat to be worth walking to, oriented *against* it rather than
   * merely near it, and — the test that matters — it has to actually break the line to the
   * pose the bot would stand in there.
   *
   * What the score then prefers is close to the bot, still facing the fight, and not so far
   * from the threat that taking it means leaving the engagement entirely.
   */
  private scoreAgainstThreat(slot: CoverSlot, myDist: number, perception: Perception): number {
    const toThreatX = this.threatX - slot.x;
    const toThreatZ = this.threatZ - slot.z;
    const threatDist = Math.hypot(toThreatX, toThreatZ);
    if (threatDist < 1.5) return -Infinity;

    // The cover has to be oriented against the threat, not merely near it.
    const fx = -simSin(slot.facingYaw);
    const fz = -simCos(slot.facingYaw);
    const facing = (toThreatX * fx + toThreatZ * fz) / threatDist;
    if (facing < MIN_FACING) return -Infinity;

    // The test that matters: standing here, can the threat see me?
    if (!this.protectsSlot(slot, this.threatX, this.threatY, this.threatZ, perception)) return -Infinity;

    return (
      30 - myDist * 1.6 + facing * 8 - Math.abs(threatDist - 12) * 0.35 + (slot.height === 'high' ? 2 : 0)
    );
  }

  /** The one raycast that decides whether a slot is cover: threat eye to the pose held there. */
  private protectsSlot(
    slot: CoverSlot,
    tx: number,
    ty: number,
    tz: number,
    perception: Perception,
  ): boolean {
    const torso = slot.height === 'low' ? CROUCH_TORSO : STAND_TORSO;
    return !perception.clearLine(tx, ty, tz, slot.x, slot.y + torso, slot.z);
  }

  /**
   * Can a bot in this slot lean out and see the threat? (S5)
   *
   * Both sides of the cover's own face, because which side is free is the map's business, and
   * for low cover standing up over it as well — that is what makes a waist-high crate a firing
   * position rather than somewhere to wait out the fight.
   */
  private canPeekFrom(slotIndex: number, slot: CoverSlot, perception: Perception): boolean {
    const eyeY = slot.y + PEEK_EYE;
    slot.peekSide = 0;
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? 1 : -1;
      const px = slot.x + this.peekOffsetX(slotIndex, side) * PEEK_REACH;
      const pz = slot.z + this.peekOffsetZ(slotIndex, side) * PEEK_REACH;
      if (perception.clearLine(this.threatX, this.threatY, this.threatZ, px, eyeY, pz)) {
        slot.peekSide = side;
        return true;
      }
    }
    return slot.height === 'low' && perception.clearLine(this.threatX, this.threatY, this.threatZ, slot.x, eyeY, slot.z);
  }

  /**
   * Hold this slot if there is room, or if it is nearer than the furthest one held.
   *
   * Two ways in: there is room, or it is nearer than the furthest one held and takes that
   * slot's place. Either way the furthest is re-found, because which candidate is now the one
   * to beat has changed.
   */
  private offerCandidate(i: number, dist: number, count: number): number {
    if (count < MAX_SCORED) {
      this.candidateIndex[count] = i;
      this.candidateDist[count] = dist;
      const held = count + 1;
      if (held === MAX_SCORED) this.findWorstCandidate(held);
      return held;
    }

    if (dist >= this.worstDist || this.worstAt < 0) return count;
    this.candidateIndex[this.worstAt] = i;
    this.candidateDist[this.worstAt] = dist;
    // Re-find the worst slot; the array is 16 long so this is cheaper than a heap.
    this.findWorstCandidate(count);
    return count;
  }

  /**
   * Find the furthest of the `count` candidates held, into `worstDist`/`worstAt`.
   *
   * Written out twice before — once on filling the array and once on every replacement after
   * that — which was identical both times and the whole of `gatherNearest`'s complexity and
   * depth. It allocates nothing, which is the property the two inline copies were protecting.
   */
  private findWorstCandidate(count: number): void {
    this.worstDist = -Infinity;
    this.worstAt = -1;
    for (let k = 0; k < count; k++) {
      const d = this.candidateDist[k] ?? 0;
      if (d > this.worstDist) {
        this.worstDist = d;
        this.worstAt = k;
      }
    }
  }
  //#endregion
}
//#endregion
