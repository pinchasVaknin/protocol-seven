/**
 * Who fixes the enemy in place and who goes round him (bot AI plan, S6).
 *
 * Two bots shooting at the same man from the same doorway is two bots doing one job. The
 * coordinator reads the team's contacts and decides, per enemy, which bot holds his attention
 * (BASE) and which one walks to a cell 75-135 degrees off that line (FLANK). Nothing reads the
 * orders yet: this stage exists so the orders can be watched in the panel and counted in the
 * tally before they move anybody, which is the only way to tell a sensible order from a
 * plausible-looking one.
 *
 * **Everything it knows about an enemy comes from the BASE's blackboard** (R6). Not his body,
 * not his velocity, not the navmesh under his feet — the remembered sighting and nothing else.
 * Move an enemy without being seen and the orders do not change; there is a test that does
 * exactly that, because it is the one property that makes a flank earned rather than granted.
 *
 * It draws no random number, writes to no blackboard and touches no command, so every oracle
 * has to come back byte-identical with it on. That is the stage's acceptance line.
 *
 * Costs are held down by three things: it runs for one team every 30 ticks rather than per
 * tick, it stops asking about a target it has already placed, and it never spends more than
 * `RAY_CAP` line-of-sight rays in one call — a cell whose cost is already no better than the
 * best is skipped before it costs a ray, which is what keeps the cap from being the thing that
 * decides the manoeuvre.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { DEG2RAD } from '../core/MathUtil';
import { simCos, simSin } from '../core/SimMath';
import type { BotTeam, BotTier } from '../core/Vocabulary';
import type { WeaponClass } from '../weapons/WeaponDefs';
import type { NavGrid } from '../world/NavGrid';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export type SquadRole = 'NONE' | 'BASE' | 'FLANK';

/** One bot's standing order. Rewritten in place; a bot never has two. */
export interface SquadOrder {
  role: SquadRole;
  targetId: number;
  /** The navmesh cell a FLANK order sends the bot to, or -1 for a BASE. */
  cell: number;
  /**
   * The tick the order reaches the bot it is for (S7).
   *
   * An order is something a man says, so it arrives when his voice would have: the BASE is
   * told to do what it is already doing and starts at once, and the flanker hears it a tier's
   * delay later. `untilTick` still counts from the tick the order was made, so a late order is
   * a shorter order rather than a longer manoeuvre.
   */
  startTick: number;
  untilTick: number;
}

/**
 * What the enemy's position is *believed* to be. The blackboard satisfies it (R6).
 *
 * Structural and read-only on purpose: the coordinator cannot reach a body through this, and
 * the compiler is what says so.
 */
export interface SquadBelief {
  readonly targetId: number;
  readonly hasKnownTarget: boolean;
  readonly hasLos: boolean;
  readonly sinceLos: number;
  readonly lastKnownX: number;
  readonly lastKnownY: number;
  readonly lastKnownZ: number;
  readonly lastKnownFeetY: number;
}

/** What the coordinator needs of a squad member. `Bot` satisfies it. */
export interface SquadMember {
  readonly entityId: number;
  readonly team: BotTeam;
  readonly px: number;
  readonly py: number;
  readonly pz: number;
  readonly health: { readonly alive: boolean };
  readonly healthFraction: number;
  readonly reloading: boolean;
  readonly tierName: BotTier;
  readonly weapons: { readonly definition: { readonly class: WeaponClass } };
  readonly blackboard: SquadBelief;
  readonly brain: { readonly objectivePriority: number };
}

export interface SquadDeps {
  readonly nav: NavGrid;
  /**
   * How an order travels: the callout layer's own delay, error and loss (S7).
   *
   * The same generator, so the squad's orders and the squad's talking are one sequence rather
   * than two, and a tier that calls late is a tier whose orders arrive late.
   */
  readonly post: {
    lost(): boolean;
    delayFor(tier: BotTier): number;
    jitter(tier: BotTier): number;
  };
  readonly perception: {
    clearLine(ax: number, ay: number, az: number, bx: number, by: number, bz: number): boolean;
  };
  readonly tally: {
    noteSquadOrder(): void;
    noteSquadManoeuvre(): void;
    noteSquadFailure(): void;
    noteSquadRays(rays: number): void;
  };
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Seconds since the last sighting for a contact to be worth organising around. */
const CONTACT_MEMORY = 3;

/** How far from the BASE's remembered sighting a flanker may be standing, in metres. */
const FLANK_RADIUS = 28;
const FLANK_MIN_HEALTH = 0.6;
/** A flanker already below this is sent nowhere and loses the order it has. */
const FLANK_KEEP_HEALTH = 0.5;
/** Plant and defuse are never interrupted; a flag capture may be (D3). */
const FLANK_MAX_PRIORITY = 0.9;

/**
 * Where a flank may stand: degrees off the line from the enemy to the BASE, and how far out.
 *
 * Under 75 degrees is beside the man already shooting and over 135 is behind him, and both
 * read as the squad bunching up rather than working.
 */
const CELL_ANGLES = [75, -75, 105, -105, 135, -135] as const;
const CELL_RADII = [9, 13] as const;
/** How far the flanker itself may have to walk, in metres. */
const CELL_MIN_WALK = 2;
const CELL_MAX_WALK = 26;
/** Charged when the walk itself can be watched from where the enemy was. */
const SEEN_PENALTY = 0.6;
/** Metres of eye above a cell, and of chest above the ground at the midpoint. */
const EYE_ABOVE_CELL = 1.55;
const MID_ABOVE_GROUND = 1.3;

/** Rays one `update` may spend, however many candidates there are. */
const RAY_CAP = 40;

/** How long each order stands, in ticks, and how long a failed target is left alone. */
const BASE_TICKS = 420;
const FLANK_TICKS = 480;
const FAILURE_BACKOFF = 60;

/**
 * What a weapon is worth in the job of holding a man's attention.
 *
 * A machine gun can keep somebody's head down for as long as it likes; a shotgun cannot do it
 * at all and a launcher that tries will kill its own flanker.
 */
const CLASS_WEIGHT: Readonly<Record<WeaponClass, number>> = {
  LMG: 3,
  AR: 2,
  MARKSMAN: 2,
  SNIPER: 2,
  SMG: 0,
  PISTOL: -1,
  SHOTGUN: -2,
  LAUNCHER: -2,
};
//#endregion

// =================================== CLASS SquadCoordinator =================================== \\
//#region Class SquadCoordinator
export class SquadCoordinator {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly deps: SquadDeps;

  /**
   * One order record per bot the coordinator has ever seen, and the id that owns each.
   *
   * Parallel arrays with a map from id to slot rather than a map of records: a record is
   * rewritten in place and never replaced, and walking an array by index allocates nothing
   * where iterating a Map allocates an iterator (R5).
   */
  private readonly orders: SquadOrder[] = [];
  private readonly ownerIds: number[] = [];
  private readonly slots = new Map<number, number>();

  /** The tick a target was last given up on, so the squad stops asking every 30 ticks. */
  private readonly failedAt = new Map<number, number>();

  /** Rays spent in the current `update`, against `RAY_CAP`. */
  private rays = 0;
  /** What `pickCell` found, kept as fields because a returned pair would be an allocation. */
  private pickedCell = -1;
  private pickedCost = 0;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(deps: SquadDeps) {
    this.deps = deps;
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * One team's orders, recomputed. The director calls it for A and B on different ticks.
   *
   * Contacts are taken in member order, so which enemy gets organised first is a property of
   * the roster and not of the iteration.
   */
  update(tick: number, team: BotTeam, members: readonly SquadMember[]): void {
    this.rays = 0;
    this.expire(tick, members);
    for (let i = 0; i < members.length; i++) {
      const member = members[i];
      if (member === undefined || !this.isContact(member, team)) continue;
      const targetId = member.blackboard.targetId;
      if (this.isPlaced(targetId, tick)) continue;
      this.formUp(tick, team, members, targetId);
    }
    this.deps.tally.noteSquadRays(this.rays);
  }

  /** The order a bot is under, or null. For the debug read-out: it ignores `startTick`. */
  orderFor(entityId: number): SquadOrder | null {
    const slot = this.slots.get(entityId);
    if (slot === undefined) return null;
    const order = this.orders[slot];
    if (order === undefined || order.role === 'NONE') return null;
    return order;
  }

  /**
   * The order a bot is under **and has heard**, or null. What the brain is given (S7).
   *
   * An order that has been made but not yet arrived is invisible to the bot it is for; the
   * panel still shows it, because a plan you cannot see while it is in the post is a plan you
   * cannot debug.
   */
  orderNow(entityId: number, tick: number): SquadOrder | null {
    const order = this.orderFor(entityId);
    if (order === null || order.startTick > tick) return null;
    return order;
  }

  /** Drop whatever a bot was told to do: it died, it left the roster, or it respawned. */
  release(entityId: number): void {
    const slot = this.slots.get(entityId);
    if (slot === undefined) return;
    const order = this.orders[slot];
    if (order === undefined) return;
    order.role = 'NONE';
    order.targetId = -1;
    order.cell = -1;
  }

  /** A new match: no orders, no memory of failures. */
  reset(): void {
    for (let i = 0; i < this.orders.length; i++) this.release(this.ownerIds[i] ?? -1);
    this.failedAt.clear();
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * Orders that have run out, lost their holder, or whose flanker is now too hurt to go.
   *
   * A hurt flanker is let off rather than replaced: it is already somewhere, and a bot that
   * has been shot on the way round has learned something about the route.
   */
  private expire(tick: number, members: readonly SquadMember[]): void {
    for (let i = 0; i < this.orders.length; i++) {
      const order = this.orders[i];
      if (order === undefined || order.role === 'NONE') continue;
      if (order.untilTick <= tick) {
        this.release(this.ownerIds[i] ?? -1);
        continue;
      }
      const holder = this.memberById(members, this.ownerIds[i] ?? -1);
      const hurt = order.role === 'FLANK' && holder !== null && holder.healthFraction < FLANK_KEEP_HEALTH;
      if (holder === null || !holder.health.alive || hurt) this.release(this.ownerIds[i] ?? -1);
    }
  }

  /** A living member of this team that has seen its target recently enough to organise around. */
  private isContact(member: SquadMember, team: BotTeam): boolean {
    if (member.team !== team || !member.health.alive) return false;
    const belief = member.blackboard;
    return belief.hasKnownTarget && belief.targetId >= 0 && belief.sinceLos < CONTACT_MEMORY;
  }

  /** This enemy already has both halves of a manoeuvre, or was given up on a moment ago. */
  private isPlaced(targetId: number, tick: number): boolean {
    const failed = this.failedAt.get(targetId);
    if (failed !== undefined && tick - failed < FAILURE_BACKOFF) return true;
    let base = false;
    let flank = false;
    for (let i = 0; i < this.orders.length; i++) {
      const order = this.orders[i];
      if (order === undefined || order.targetId !== targetId) continue;
      if (order.role === 'BASE') base = true;
      if (order.role === 'FLANK') flank = true;
    }
    return base && flank;
  }

  /**
   * Put one manoeuvre together: a BASE to hold the man and a FLANK to come round him.
   *
   * Both orders are issued together or neither is. A flank with nobody holding the enemy's
   * attention is a bot walking into the open, which is worse than no plan at all.
   */
  private formUp(tick: number, team: BotTeam, members: readonly SquadMember[], targetId: number): void {
    const base = this.pickBase(members, team, targetId);
    if (base === null) return;
    const belief = base.blackboard;
    const bearing = Math.atan2(base.pz - belief.lastKnownZ, base.px - belief.lastKnownX);

    let flanker: SquadMember | null = null;
    let cell = -1;
    let cost = Infinity;
    for (let i = 0; i < members.length; i++) {
      const member = members[i];
      if (member === undefined || !this.canFlank(member, team, base, targetId)) continue;
      this.pickCell(member, belief, bearing, cost);
      if (this.pickedCell < 0) continue;
      flanker = member;
      cell = this.pickedCell;
      cost = this.pickedCost;
    }

    // The draw that loses an order is the same draw that loses a shout, and it comes before
    // the two that move the cell, so the sequence depends on the roster and not on the map.
    if (flanker === null || this.deps.post.lost()) {
      // Once per contact given up, not once per retry: the back-off expires every 60 ticks and
      // the team thinks every 30, so counting here counted the waiting (the repairs).
      if (!this.failedAt.has(targetId)) this.deps.tally.noteSquadFailure();
      this.failedAt.set(targetId, tick);
      return;
    }
    const heard = this.movedCell(base.tierName, cell, belief);
    const arrives = tick + this.deps.post.delayFor(base.tierName);
    this.failedAt.delete(targetId);
    this.deps.tally.noteSquadManoeuvre();
    this.issue(base, 'BASE', targetId, -1, tick, tick + BASE_TICKS);
    this.issue(flanker, 'FLANK', targetId, heard, arrives, tick + FLANK_TICKS);
  }

  /**
   * The cell as the flanker heard it: a couple of metres off, or exactly right (S7).
   *
   * A point that lands off the navmesh is not a worse order, it is no order, so the error is
   * dropped rather than clamped — which is also why a cramped map produces sharper orders than
   * an open one, as it should.
   */
  private movedCell(tier: BotTier, cell: number, belief: SquadBelief): number {
    const nav = this.deps.nav;
    const x = nav.centerX(nav.indexOfX(cell)) + this.deps.post.jitter(tier);
    const z = nav.centerZ(nav.indexOfZ(cell)) + this.deps.post.jitter(tier);
    const moved = nav.cellAtY(x, belief.lastKnownFeetY, z);
    return moved < 0 ? cell : moved;
  }

  /**
   * Who holds the enemy's attention: the one already doing it, or the best placed to start.
   *
   * Line of sight is required — the job is to be shot at — and a RECRUIT is never given it
   * (D4), because a bot that cannot shoot straight cannot pin anybody down.
   */
  private pickBase(members: readonly SquadMember[], team: BotTeam, targetId: number): SquadMember | null {
    let best: SquadMember | null = null;
    let bestScore = -Infinity;
    for (let i = 0; i < members.length; i++) {
      const member = members[i];
      if (member === undefined || !this.isContact(member, team)) continue;
      if (member.blackboard.targetId !== targetId) continue;
      if (this.holdsBase(member, targetId)) return member;
      if (!member.blackboard.hasLos || member.tierName === 'RECRUIT') continue;
      const score = (CLASS_WEIGHT[member.weapons.definition.class] ?? 0) + member.healthFraction;
      // Strictly better, so a tie goes to the member the roster reached first.
      if (score <= bestScore) continue;
      bestScore = score;
      best = member;
    }
    return best;
  }

  /** Already holding this enemy's attention, so the job is not reassigned under it. */
  private holdsBase(member: SquadMember, targetId: number): boolean {
    const standing = this.orderFor(member.entityId);
    return standing !== null && standing.role === 'BASE' && standing.targetId === targetId;
  }

  /** A member fit to be sent round: healthy, free, armed, and not about to lose a site (D3). */
  private canFlank(member: SquadMember, team: BotTeam, base: SquadMember, targetId: number): boolean {
    if (member.team !== team || member.entityId === base.entityId || !member.health.alive) return false;
    if (member.tierName === 'RECRUIT' || member.reloading) return false;
    if (member.healthFraction <= FLANK_MIN_HEALTH) return false;
    if (this.orderFor(member.entityId) !== null) return false;
    if (member.brain.objectivePriority >= FLANK_MAX_PRIORITY) return false;
    const belief = member.blackboard;
    if (belief.hasKnownTarget && belief.targetId !== targetId) return false;
    const seen = base.blackboard;
    return Math.hypot(member.px - seen.lastKnownX, member.pz - seen.lastKnownZ) <= FLANK_RADIUS;
  }

  /**
   * The cheapest cell this member can flank to, into `pickedCell` / `pickedCost`.
   *
   * `limit` is the best cost any other candidate has already managed: a pair that cannot beat
   * it is dropped before it costs a ray, which is what the ray cap depends on.
   */
  private pickCell(member: SquadMember, belief: SquadBelief, bearing: number, limit: number): void {
    this.pickedCell = -1;
    this.pickedCost = limit;
    for (let a = 0; a < CELL_ANGLES.length; a++) {
      const angle = bearing + (CELL_ANGLES[a] ?? 0) * DEG2RAD;
      for (let r = 0; r < CELL_RADII.length; r++) {
        this.considerCell(member, belief, angle, CELL_RADII[r] ?? 0);
      }
    }
  }

  /** One angle and radius: the cell it lands on, what it costs, and whether it is usable. */
  private considerCell(member: SquadMember, belief: SquadBelief, angle: number, radius: number): void {
    const nav = this.deps.nav;
    const x = belief.lastKnownX + simCos(angle) * radius;
    const z = belief.lastKnownZ + simSin(angle) * radius;
    const cell = nav.cellAtY(x, belief.lastKnownFeetY, z);
    if (cell < 0) return;
    const cellX = nav.centerX(nav.indexOfX(cell));
    const cellZ = nav.centerZ(nav.indexOfZ(cell));
    const walk = Math.hypot(cellX - member.px, cellZ - member.pz);
    if (walk < CELL_MIN_WALK || walk > CELL_MAX_WALK) return;

    let cost = walk / 10;
    if (cost >= this.pickedCost) return;
    if (this.walkIsWatched(member, belief, cellX, nav.heightAt(cell), cellZ)) cost += SEEN_PENALTY;
    if (cost >= this.pickedCost) return;
    if (!this.ray(cellX, nav.heightAt(cell) + EYE_ABOVE_CELL, cellZ, belief)) return;
    this.pickedCell = cell;
    this.pickedCost = cost;
  }

  /** Whether the walk out to a flank cell can be watched from where the enemy was. */
  private walkIsWatched(
    member: SquadMember,
    belief: SquadBelief,
    cellX: number,
    cellY: number,
    cellZ: number,
  ): boolean {
    const midX = (member.px + cellX) * 0.5;
    const midY = (member.py + cellY) * 0.5 + MID_ABOVE_GROUND;
    const midZ = (member.pz + cellZ) * 0.5;
    return this.ray(midX, midY, midZ, belief);
  }

  /**
   * One line of sight to the remembered sighting, against the cap.
   *
   * A call past the cap answers "blocked". It costs the squad a manoeuvre rather than the tick
   * a spike, and `squadRays` says in the bench how close a real match comes to the ceiling.
   */
  private ray(x: number, y: number, z: number, belief: SquadBelief): boolean {
    if (this.rays >= RAY_CAP) return false;
    this.rays++;
    return this.deps.perception.clearLine(x, y, z, belief.lastKnownX, belief.lastKnownY, belief.lastKnownZ);
  }

  private issue(
    member: SquadMember,
    role: SquadRole,
    targetId: number,
    cell: number,
    startTick: number,
    untilTick: number,
  ): void {
    const order = this.orders[this.slotOf(member.entityId)];
    if (order === undefined) return;
    order.role = role;
    order.targetId = targetId;
    order.cell = cell;
    order.startTick = startTick;
    order.untilTick = untilTick;
    this.deps.tally.noteSquadOrder();
  }

  /** The record for a bot, made once and rewritten for the rest of the match. */
  private slotOf(entityId: number): number {
    const known = this.slots.get(entityId);
    if (known !== undefined) return known;
    const slot = this.orders.length;
    this.orders.push({ role: 'NONE', targetId: -1, cell: -1, startTick: 0, untilTick: 0 });
    this.ownerIds.push(entityId);
    this.slots.set(entityId, slot);
    return slot;
  }

  private memberById(members: readonly SquadMember[], entityId: number): SquadMember | null {
    for (let i = 0; i < members.length; i++) {
      const member = members[i];
      if (member !== undefined && member.entityId === entityId) return member;
    }
    return null;
  }
  //#endregion
}
//#endregion
