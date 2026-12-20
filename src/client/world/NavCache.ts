/**
 * One navmesh per map per page, wherever the client asks for one (2026-12-20).
 *
 * ## What it is fixing
 *
 * `BotDirector` bakes its own navmesh in its constructor unless one is handed to it. On the
 * server nothing ever reaches that branch: `MapBakery` bakes all five maps before the listener
 * opens and hands each instance the shared grid, because — S4.19 — *"baking on demand would put
 * bake time straight into the transition the players are supposed to experience as seamless."*
 *
 * The client had no such thing, so every solo match baked its own. Measured on Crownstone
 * (2026-12-20): `buildWorld` 201.8 ms, of which `Match.createBots` 166.9 and the bake itself
 * **162.5** — 115,200 cells and 281,201 links, on the one frame that cuts from the loading
 * pictures into the match. Three launches in a row measured 231.5, 184.5 and 201.8 ms: PLAY
 * AGAIN on the same map paid again, every time.
 *
 * The menu already knew better. `MenuBackdrop` kept a private `Map<string, NavGrid>` so the
 * fight behind the menu bakes once per map per page — and then the match threw that grid away
 * and baked the same one again. This is that cache, lifted out so both halves share it.
 *
 * ## Why sharing one grid between matches is safe
 *
 * Because the server has been doing it since M11. `MapBakery`: *"the `NavGrid`. Every array on
 * it is filled during the bake and read-only after."* What is **not** shared, there or here, is
 * anything that carries a reservation or an RNG stream — `Pathfinder`, `CoverIndex`,
 * `SpawnSelector` are built per match from the shared grid, and `BotDirector` already does that.
 *
 * ## What the key is, and why it is the whole of the input
 *
 * A bake reads three things: the map's geometry, the bake options, and the collision skin
 * (`overlapCapsule` pads its broadphase by it). The geometry is a function of the map def, which
 * no longer changes once the page has loaded; the other two come from a `MovementConfig`, and
 * **that one is mutable** — the tuning panel holds a reference to the live object. So the key
 * carries every field of the resolved options and the skin beside them, and a tuned value gives
 * a different key and a fresh bake rather than a stale grid. `NavCache.test.ts` holds that
 * promise by changing each field in turn and insisting the cache misses.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { navBakeOptionsFor } from '../../shared/ai/BotDirector';
import { logger } from '../../shared/core/Log';
import type { MovementConfig } from '../../shared/player/MovementConfig';
import type { CollisionWorld } from '../../shared/world/CollisionWorld';
import {
  bakeNavmeshChunked,
  type NavBakeOptions,
  type NavBakeSlice,
  type NavGrid,
} from '../../shared/world/Navmesh';
import type { MapDef } from '../../shared/world/maps/types';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** One map's grid, and what it cost. */
export interface NavCacheEntry {
  readonly mapId: string;
  readonly grid: NavGrid;
  /** Milliseconds the bake took. Zero for a grid that was baked elsewhere and handed over. */
  readonly bakeMs: number;
  /** Typed-array bytes the grid holds, counted the way `MapBakery` counts them. */
  readonly bytes: number;
}

export interface NavCacheReport {
  readonly entries: readonly { readonly mapId: string; readonly bakeMs: number; readonly bytes: number }[];
  /** Bakes this cache ran. One per map per page is the whole point of it. */
  readonly bakes: number;
  /** Asks it answered without baking. */
  readonly hits: number;
  /** Grids handed to it that something else had already baked. */
  readonly adopted: number;
  /** Bakes started and not finished -- one sliced bake being fed a budget a frame. */
  readonly pending: number;
  readonly bytes: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const log = logger('NavCache');
//#endregion

// ======================================= CLASS NavCache ======================================= \\
//#region Class NavCache
export class NavCache {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  /**
   * By the full key, not by map id.
   *
   * A map id is what a reader expects and it is not enough: the same map tuned to a different
   * capsule or a different slope limit is a different graph, and handing out the old one would
   * be a bot walking through a wall that the tuning panel had just made solid.
   */
  private readonly byKey = new Map<string, NavCacheEntry>();

  /**
   * Bakes started and not yet finished, by the same key.
   *
   * A suspended bake holds its own half-filled grid, which is the whole of its state: resuming
   * it is calling `next` again, and a caller that walks away leaves nothing behind but memory.
   */
  private readonly pending = new Map<string, Generator<NavBakeSlice, NavGrid>>();

  private bakes = 0;
  private hits = 0;
  private adopted = 0;
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * The grid for this map and this movement, or null. Bakes nothing.
   *
   * For a caller that wants to know whether it still owes a bake — `MenuBackdrop` schedules
   * one a few frames out and needs to know whether to bother.
   */
  lookup(def: MapDef, movement: MovementConfig): NavGrid | null {
    return this.byKey.get(keyOf(def, movement))?.grid ?? null;
  }

  /**
   * The grid for this map and this movement, baking it if this is the first ask.
   *
   * `world` is only read on a miss, so a caller that already holds a collision world may pass
   * it without wondering whether the call will use it.
   */
  take(def: MapDef, world: CollisionWorld, movement: MovementConfig): NavGrid {
    const key = keyOf(def, movement);
    const held = this.byKey.get(key);
    if (held !== undefined) {
      this.hits++;
      return held.grid;
    }
    const steps = this.stepsFor(key, def, world, movement);
    for (;;) {
      const step = steps.next();
      if (step.done === true) return this.finish(key, def, step.value);
    }
  }

  /**
   * Bake this map's navmesh a slice at a time, for about `budgetMs`. True once it is held.
   *
   * For the loading pictures. Crownstone's bake is 162 ms, so a caller that wants it done
   * without a frame anybody can see has to come back for it over several frames -- and the
   * first thing this does on a later call is pick up the bake where it left off, not start one.
   * One slice always runs, however small the budget, so a caller cannot starve it by accident.
   */
  pump(def: MapDef, world: CollisionWorld, movement: MovementConfig, budgetMs: number): boolean {
    const key = keyOf(def, movement);
    if (this.byKey.has(key)) return true;
    const steps = this.stepsFor(key, def, world, movement);
    const until = performance.now() + Math.max(0, budgetMs);
    do {
      const step = steps.next();
      if (step.done === true) {
        this.finish(key, def, step.value);
        return true;
      }
    } while (performance.now() < until);
    return false;
  }

  /**
   * Drop every bake that is in flight, finished or not.
   *
   * For a launch the player walked out of: the half-filled grid is a megabyte and a half of
   * typed arrays over a collision world that is about to be disposed, and nobody is waiting
   * for it. The next ask starts the bake again, which costs nothing anyone is watching.
   */
  abandonPending(): void {
    for (const steps of this.pending.values()) steps.return(undefined as unknown as NavGrid);
    this.pending.clear();
  }

  /**
   * Keep a grid something else baked, so the next ask for the same map does not bake again.
   *
   * `MenuSkirmish` bakes its own when the backdrop's scheduled bake has not run yet; without
   * this that grid would be dropped with the skirmish and the match would pay for it again.
   */
  remember(def: MapDef, movement: MovementConfig, grid: NavGrid): void {
    const key = keyOf(def, movement);
    if (this.byKey.has(key)) return;
    this.adopted++;
    this.store(key, def.id, grid, 0);
  }

  /** Everything this cache holds, for the console and for a test. */
  report(): NavCacheReport {
    const entries = [...this.byKey.values()].map((e) => ({
      mapId: e.mapId,
      bakeMs: Math.round(e.bakeMs),
      bytes: e.bytes,
    }));
    return {
      entries,
      bakes: this.bakes,
      hits: this.hits,
      adopted: this.adopted,
      pending: this.pending.size,
      bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    };
  }

  /** Drop everything, counters included. For tests, and for a console that wants a clean read. */
  clear(): void {
    this.abandonPending();
    this.byKey.clear();
    this.bakes = 0;
    this.hits = 0;
    this.adopted = 0;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /** The bake for this key: the one already in flight, or a new one. */
  private stepsFor(
    key: string,
    def: MapDef,
    world: CollisionWorld,
    movement: MovementConfig,
  ): Generator<NavBakeSlice, NavGrid> {
    const held = this.pending.get(key);
    if (held !== undefined) return held;
    const steps = bakeNavmeshChunked(world, def.navBounds, navBakeOptionsFor(def, movement));
    this.pending.set(key, steps);
    return steps;
  }

  /** Keep what a bake produced, whether it ran in one call or over thirty frames. */
  private finish(key: string, def: MapDef, grid: NavGrid): NavGrid {
    this.pending.delete(key);
    this.bakes++;
    // `stats.bakeMs` is the bake's own accounting of the work it did, which for a sliced bake
    // is the only honest number: wall time would be however long the caller took to ask.
    this.store(key, def.id, grid, grid.stats.bakeMs);
    log.info(
      `${def.name}: navmesh baked in ${grid.stats.bakeMs.toFixed(0)} ms ` +
        `(${String(grid.stats.walkable)} walkable of ${String(grid.stats.cells)} cells). ` +
        `Kept for the rest of the page.`,
    );
    return grid;
  }

  private store(key: string, mapId: string, grid: NavGrid, bakeMs: number): void {
    this.byKey.set(key, { mapId, grid, bakeMs, bytes: gridBytes(grid) });
  }
  //#endregion
}
//#endregion

// ===================================== DERIVED CONSTANTS ====================================== \\
//#region Derived Constants
/**
 * One for the page, like `shadowStage` and `gpuWarmup`.
 *
 * The thing being cached is per page by definition — a navmesh is a function of a map that does
 * not change while the tab is open — and the two callers are a menu backdrop and a match, which
 * have no object in common to hang it on short of `Game` itself.
 */
export const navCache = new NavCache();
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * Every input of a bake, in one string.
 *
 * Written out field by field rather than with `JSON.stringify` over the options object, because
 * a stringify would quietly carry a new field into the key with no reader ever noticing, and the
 * test that guards this asks the opposite question: that each field is *deliberately* in here.
 */
function keyOf(def: MapDef, movement: MovementConfig): string {
  const opts: NavBakeOptions = navBakeOptionsFor(def, movement);
  const seeds = opts.seeds.map((s) => `${String(s.x)},${String(s.y)},${String(s.z)}`).join(';');
  const bounds = def.navBounds;
  return [
    def.id,
    opts.cellSize,
    opts.capsuleRadius,
    opts.standHeight,
    opts.stepHeight,
    opts.maxDrop,
    opts.mantleHeight,
    opts.dropHeight,
    opts.minGroundY,
    opts.layers,
    opts.asBody ? 1 : 0,
    // Not one of the options: `overlapCapsule` pads its broadphase by the skin, so the bake
    // reads it through the collision world the caller configured from this same config.
    movement.collisionSkin,
    bounds.min.x,
    bounds.min.y,
    bounds.min.z,
    bounds.max.x,
    bounds.max.y,
    bounds.max.z,
    seeds,
  ].join('|');
}

/** Typed-array bytes a grid holds. The same count `MapBakery.collisionBytes` makes. */
function gridBytes(grid: NavGrid): number {
  let total = 0;
  for (const value of Object.values(grid)) {
    if (ArrayBuffer.isView(value)) total += value.byteLength;
  }
  return total;
}
//#endregion
