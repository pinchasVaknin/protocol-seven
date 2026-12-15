/**
 * What a bot team works out about a map on its own (bot AI plan, S5c-A).
 *
 * Two numbers per navmesh cell: how **exposed** a place is to the positions bots patrol from,
 * and how much of the map's **traffic** goes through it. Nothing reads them yet — S5c-B and
 * S5c-C are what turn them into cover and into routes — so this stage is pure compute and the
 * match is expected to play out byte for byte as it did before.
 *
 * Three properties make it safe to run inside a live tick:
 *
 *  - **Bucketed to two metres.** A value per half-metre cell is noise and sixteen times the
 *    rays. Four by four cells share one sample, per layer, and every walkable cell of a bucket
 *    takes its bucket's value.
 *  - **Budgeted in counts, never milliseconds.** `step(600)` does the same work on a fast
 *    machine and a slow one, so a run is reproducible and a replay stays a replay. A path
 *    search is one indivisible unit and is charged a whole tick's budget.
 *  - **Nothing shared.** Its own `Rng`, its own `Pathfinder`; the only borrowed thing is
 *    `Perception.clearLine`, which owns no state across calls.
 *
 * It finishes about ten seconds into a match on the small maps. A dense map is given fewer rays
 * a tick (`analysisBudgetFor`, in the director) so its cost per tick stays flat, and takes
 * minutes instead. Until it finishes, bots behave as they did before S5c.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { Rng } from '../core/Rng';
import type { NavGrid } from '../world/NavGrid';
import type { BakedExposure } from './BakedExposure';
import type { CoverSink } from './Cover';
import { Path, type PathClient, type Pathfinder } from './Pathing';
import type { Perception } from './Perception';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** What the analysis found, for the debug panel and the stage's own report. */
export interface MapAnalysisReport {
  readonly ready: boolean;
  /** Median exposure over the walkable cells, 0..1. */
  readonly medianExposure: number;
  /** The busiest bucket's share of the sampled routes, 0..1. */
  readonly topTraffic: number;
  readonly rays: number;
  readonly searches: number;
  /** Cover slots the wall scan added to the index (S5c-B). */
  readonly coverFound: number;
  /** Searches that found a way. The rest hit `SEARCH_NODES` and were dropped. */
  readonly routesFound: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Navmesh cells per bucket side: four 0.5 m cells, so two metres, per layer. */
const BUCKET_CELLS = 4;

/** Eye height an observer looks from, and chest height the sample is seen at, metres. */
const OBSERVER_EYE = 1.6;
const SAMPLE_CHEST = 1.4;

/** Routes sampled for traffic. The prototype's figure: 300 searches cost 112-143 ms in all. */
const TRAFFIC_ROUTES = 300;

/**
 * What one route search is charged against `step`'s budget.
 *
 * A search cannot be split, so it is charged a whole tick's allowance: with the director's
 * `step(600)` that is one search per tick, and ten in one tick would be a 4 ms spike.
 */
const SEARCH_COST = 600;

/**
 * A* nodes one analysis search may spend before it is abandoned.
 *
 * The cap is what keeps the worst tick of a match inside its budget: a search is indivisible,
 * so whatever one costs lands on one tick. Measured on the three real maps, a cap of 6,000 put
 * the longest searches at 4-5 ms, which is the whole tick on its own; at 3,000 they cost about
 * half that and all 300 routes still find a way. `routesFound` keeps that trade visible.
 */
const SEARCH_NODES = 4500;

/**
 * Cells the last pass hands their bucket's numbers per unit of budget (S5c-A).
 *
 * Twenty, because a cell costs about a twentieth of what a raycast does and a budget that
 * charged them alike would make the final pass a 6 ms tick on a map with 100,000 cells —
 * measured, on Foundry, before this pass was budgeted at all.
 */
const SPREAD_PER_UNIT = 20;

/**
 * The wall scan (S5c-B): one lattice point every `SCAN_STRIDE` cells, a metre apart at the
 * 0.5 m nav cell, and from each a metre-long ray in eight directions at two heights.
 *
 * Crouch height and standing height, because that is the difference between cover a bot hides
 * behind and cover it has to lie down for. Sixteen rays is what a lattice point costs.
 */
const SCAN_STRIDE = 2;
const SCAN_REACH = 1;
const SCAN_LOW = 0.77;
const SCAN_HIGH = 1.5;
const SCAN_DIRS_X = [1, 0.7071, 0, -0.7071, -1, -0.7071, 0, 0.7071] as const;
const SCAN_DIRS_Z = [0, 0.7071, 1, 0.7071, 0, -0.7071, -1, -0.7071] as const;
const SCAN_RAYS_PER_POINT = SCAN_DIRS_X.length * 2;


/** Keeps the analysis stream clear of every other `Rng` built from the same match seed. */
const SEED_SALT = 0x3a9;
//#endregion

// ===================================== CLASS MapAnalysis ====================================== \\
//#region Class MapAnalysis
export class MapAnalysis {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  /** Exposure per navmesh cell, 0..1. Zero until `ready`. */
  readonly exposure: Float32Array;
  /** Traffic per navmesh cell, 0..1. Zero until `ready`. */
  readonly traffic: Float32Array;

  private readonly nav: NavGrid;
  private readonly perception: Perception;
  private readonly observers: Int32Array;
  private readonly cover: CoverSink;
  private readonly rng: Rng;
  private readonly pathfinder: Pathfinder;

  /** Buckets across one layer, and in total. */
  private readonly bucketsX: number;
  private readonly bucketsZ: number;
  private readonly bucketCount: number;
  /** The cell each bucket is sampled at, or -1 for a bucket with nothing walkable in it. */
  private readonly sample: Int32Array;
  private readonly bucketExposure: Float32Array;
  private readonly bucketRoutes: Float32Array;
  /** Which search last counted a bucket, so one route counts a bucket once. */
  private readonly seenInSearch: Int32Array;

  /** Where the exposure pass is: a bucket, and the observer inside it. */
  private cursor = 0;
  private observerAt = 0;
  private seen = 0;
  /** Budget carried between calls, so a search is payable out of several small slices. */
  private credit = 0;
  /** Routes done, and how many of them found a way. */
  private routes = 0;
  private routesFound = 0;
  /** How far the last pass has got through the cells. */
  private spreadAt = 0;
  /** How far the wall scan has got through the lattice, and what it found (S5c-B). */
  private scanAt = 0;

  /**
   * What `scanAt` is multiplied by to get the lattice point to visit. 1 sweeps in order.
   *
   * See `scatterStride`: a stride coprime with the lattice walks every point exactly once, so
   * nothing is scanned twice and nothing is missed, but the order is spread over the whole map
   * instead of starting in a corner. It matters because the cover index fills up: the slots
   * that get in are the ones scanned first, and on a large map in raster order those are all
   * within the first strip swept.
   */
  private readonly scanStride: number;
  private coverFound = 0;
  private readonly latticeX: number;
  private readonly latticeZ: number;
  private readonly latticeCount: number;
  private done = false;
  private rays = 0;

  private readonly client: AnalysisPathClient;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(
    nav: NavGrid,
    perception: Perception,
    observers: Int32Array,
    pathfinderFactory: (nav: NavGrid) => Pathfinder,
    seed: number,
    cover: CoverSink,
    spread = false,
    baked: BakedExposure | null = null,
  ) {
    this.nav = nav;
    this.perception = perception;
    this.observers = observers;
    this.cover = cover;
    this.rng = new Rng(seed ^ SEED_SALT);
    this.pathfinder = pathfinderFactory(nav);

    this.exposure = new Float32Array(nav.cellCount);
    this.traffic = new Float32Array(nav.cellCount);

    this.bucketsX = Math.max(1, Math.ceil(nav.dimX / BUCKET_CELLS));
    this.bucketsZ = Math.max(1, Math.ceil(nav.dimZ / BUCKET_CELLS));
    this.bucketCount = this.bucketsX * this.bucketsZ * nav.layers;
    this.sample = new Int32Array(this.bucketCount).fill(-1);
    this.bucketExposure = new Float32Array(this.bucketCount);
    this.bucketRoutes = new Float32Array(this.bucketCount);
    this.seenInSearch = new Int32Array(this.bucketCount).fill(-1);
    this.latticeX = Math.max(1, Math.ceil(nav.dimX / SCAN_STRIDE));
    this.latticeZ = Math.max(1, Math.ceil(nav.dimZ / SCAN_STRIDE));
    this.latticeCount = this.latticeX * this.latticeZ * nav.layers;
    this.scanStride = spread ? scatterStride(this.latticeCount) : 1;
    this.findSamples();
    this.takeBaked(baked);
    this.client = new AnalysisPathClient();
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  get ready(): boolean {
    return this.done;
  }

  /**
   * Do up to `budget` units of work. True once there is nothing left to do.
   *
   * Three passes in order, each charged in units: a ray costs one, a route search costs
   * `SEARCH_COST` because it cannot be split, and the last pass hands `SPREAD_PER_UNIT` cells
   * their bucket's numbers per unit. Exposure runs first because it is what the debug view
   * draws, and because a half-counted route pass reads as a map with one quiet corridor.
   *
   * Unspent budget carries, so a caller passing fifty at a time still pays for searches. A
   * caller passing thousands gets several searches on one tick, which is the spike the
   * director's steady 600 exists to avoid.
   */
  step(budget: number): boolean {
    if (this.done) return true;
    this.credit += Math.max(0, budget);
    while (this.credit > 0 && this.cursor < this.bucketCount) {
      this.credit -= this.stepExposure(this.credit);
    }
    while (this.credit >= SEARCH_COST && this.routes < TRAFFIC_ROUTES) {
      this.stepRoute();
      this.credit -= SEARCH_COST;
    }
    if (this.cursor < this.bucketCount || this.routes < TRAFFIC_ROUTES) return false;
    while (this.credit > 0 && this.scanAt < this.latticeCount) {
      this.credit -= this.stepScan();
    }
    if (this.scanAt < this.latticeCount) return false;
    while (this.credit > 0 && this.spreadAt < this.nav.cellCount) {
      this.credit -= this.spreadOntoCells(this.credit);
    }
    if (this.spreadAt < this.nav.cellCount) return false;
    this.credit = 0;
    this.done = true;
    return true;
  }

  /**
   * The exposure pass's answer as counts of observers, for `scripts/bake-analysis.test.mjs` to
   * write down. Only meaningful once that pass is over, which `exposureDone` says.
   */
  bakedExposure(): BakedExposure {
    const observers = this.observers.length;
    const counts = new Uint16Array(this.bucketCount);
    for (let i = 0; i < counts.length; i++) counts[i] = Math.round((this.bucketExposure[i] ?? 0) * observers);
    return { observers, counts };
  }

  /** True once every bucket has its exposure, whether it was worked out or handed over. */
  get exposureDone(): boolean {
    return this.cursor >= this.bucketCount;
  }

  /** Median exposure and the busiest bucket, for the report the stage asks to print. */
  report(): MapAnalysisReport {
    return {
      ready: this.done,
      medianExposure: this.median(),
      topTraffic: this.highest(this.bucketRoutes),
      rays: this.rays,
      searches: this.routes,
      coverFound: this.coverFound,
      routesFound: this.routesFound,
    };
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * Take exposure that was worked out ahead of time, if it was cut for this map.
   *
   * The two numbers it must agree on are how many buckets the navmesh has and how many observers
   * the patrol sampling found. A table for a map that has since changed shape fails one of
   * them, and the pass is then worked out as it always was: a stale table is slow, not wrong.
   * Dividing here by the same observer count the live pass divides by makes the result the same
   * `Float32` bit for bit.
   */
  private takeBaked(baked: BakedExposure | null): void {
    const observers = this.observers.length;
    if (baked === null || observers === 0) return;
    if (baked.observers !== observers || baked.counts.length !== this.bucketCount) return;
    for (let i = 0; i < this.bucketCount; i++) this.bucketExposure[i] = (baked.counts[i] ?? 0) / observers;
    this.cursor = this.bucketCount;
  }

  /** The first walkable cell of every bucket, which is the place the bucket is measured at. */
  private findSamples(): void {
    const nav = this.nav;
    for (let cell = 0; cell < nav.cellCount; cell++) {
      if (!nav.isWalkable(cell)) continue;
      const bucket = this.bucketOf(cell);
      if (this.sample[bucket] === -1) this.sample[bucket] = cell;
    }
  }

  /** Bucket a cell belongs to: its layer, then its 4 x 4 block in plan. */
  private bucketOf(cell: number): number {
    const nav = this.nav;
    const bx = Math.floor(nav.indexOfX(cell) / BUCKET_CELLS);
    const bz = Math.floor(nav.indexOfZ(cell) / BUCKET_CELLS);
    return nav.layerOf(cell) * this.bucketsX * this.bucketsZ + bz * this.bucketsX + bx;
  }

  /**
   * Rays from one bucket's sample, up to `left` of them, and the share that got through.
   *
   * Returns what it spent, so a budget of one makes progress rather than looping: a bucket
   * with nothing walkable in it still costs a unit to skip.
   */
  private stepExposure(left: number): number {
    const cell = this.sample[this.cursor] ?? -1;
    const observers = this.observers.length;
    if (cell < 0 || observers === 0) {
      this.cursor++;
      this.observerAt = 0;
      this.seen = 0;
      return 1;
    }

    const nav = this.nav;
    const sx = nav.pointX(cell);
    const sy = nav.heightAt(cell) + SAMPLE_CHEST;
    const sz = nav.pointZ(cell);
    let spent = 0;
    while (this.observerAt < observers && spent < left) {
      const from = this.observers[this.observerAt] ?? -1;
      if (from >= 0 && this.looksClear(from, sx, sy, sz)) this.seen++;
      this.observerAt++;
      spent++;
      this.rays++;
    }
    if (this.observerAt >= observers) {
      this.bucketExposure[this.cursor] = this.seen / observers;
      this.cursor++;
      this.observerAt = 0;
      this.seen = 0;
    }
    return Math.max(1, spent);
  }

  /** One ray, from an observer's eye to a sample's chest. */
  private looksClear(from: number, sx: number, sy: number, sz: number): boolean {
    const nav = this.nav;
    const ox = nav.pointX(from);
    const oy = nav.heightAt(from) + OBSERVER_EYE;
    const oz = nav.pointZ(from);
    return this.perception.clearLine(ox, oy, oz, sx, sy, sz);
  }

  /**
   * One route between two patrol cells, counted onto every bucket it crosses.
   *
   * The search runs to completion here rather than across ticks: it is charged a whole tick's
   * budget, and a half-finished A* would make the result depend on how the work was sliced.
   */
  private stepRoute(): void {
    const observers = this.observers.length;
    const index = this.routes++;
    if (observers < 2) return;
    const a = this.observers[this.rng.int(0, observers)] ?? -1;
    // A pair of the same cell is not a pair, and a route that goes nowhere still divides into
    // the 300: on a map with few patrol cells that alone would cost a sixth of the sample.
    let b = a;
    for (let tries = 0; tries < 4 && b === a; tries++) {
      b = this.observers[this.rng.int(0, observers)] ?? -1;
    }
    if (a < 0 || b < 0 || a === b) return;

    this.client.found = false;
    this.pathfinder.request(this.client, a, b);
    // Exactly one slice, so `SEARCH_NODES` is the cap it says it is: a search that wants more
    // is abandoned rather than allowed to own the tick.
    this.pathfinder.step(SEARCH_NODES);
    if (!this.client.found) {
      this.pathfinder.cancel(this.client);
      return;
    }
    if (!this.client.reachable) return;
    this.routesFound++;
    this.pathfinder.visitRawPath((cell) => {
      const bucket = this.bucketOf(cell);
      if (this.seenInSearch[bucket] === index) return;
      this.seenInSearch[bucket] = index;
      this.bucketRoutes[bucket] = (this.bucketRoutes[bucket] ?? 0) + 1 / TRAFFIC_ROUTES;
    });
  }

  /**
   * One lattice point of the wall scan (S5c-B): is there something to hide behind here?
   *
   * Eight directions at two heights. Blocked at the waist and clear at the shoulder is low
   * cover; blocked at both is high. High wins when a point has both, because a wall is worth
   * more than a crate, and the first direction in index order wins among equals.
   *
   * Returns what it spent: a point with nothing walkable on it costs one, a scanned one costs
   * its sixteen rays whether or not they find anything.
   */
  private stepScan(): number {
    const nav = this.nav;
    const at = (this.scanAt++ * this.scanStride) % this.latticeCount;
    const layer = Math.floor(at / (this.latticeX * this.latticeZ));
    const rest = at - layer * this.latticeX * this.latticeZ;
    const cell = nav.node(
      (rest % this.latticeX) * SCAN_STRIDE,
      Math.floor(rest / this.latticeX) * SCAN_STRIDE,
      layer,
    );
    if (cell < 0 || cell >= nav.cellCount || !nav.isWalkable(cell)) return 1;

    const x = nav.pointX(cell);
    const y = nav.heightAt(cell);
    const z = nav.pointZ(cell);
    let best = -1;
    let bestHigh = false;
    for (let d = 0; d < SCAN_DIRS_X.length; d++) {
      const dx = (SCAN_DIRS_X[d] ?? 0) * SCAN_REACH;
      const dz = (SCAN_DIRS_Z[d] ?? 0) * SCAN_REACH;
      const low = !this.perception.clearLine(x, y + SCAN_LOW, z, x + dx, y + SCAN_LOW, z + dz);
      const high = !this.perception.clearLine(x, y + SCAN_HIGH, z, x + dx, y + SCAN_HIGH, z + dz);
      this.rays += 2;
      if (!low) continue;
      if (high && !bestHigh) {
        best = d;
        bestHigh = true;
      } else if (best < 0) {
        best = d;
      }
    }
    if (best >= 0) this.takeCover(best, bestHigh, x, y, z, cell);
    return SCAN_RAYS_PER_POINT;
  }

  /** Offer the slot to the index, facing the thing that blocked the ray. */
  private takeCover(dir: number, high: boolean, x: number, y: number, z: number, cell: number): void {
    const dx = SCAN_DIRS_X[dir] ?? 0;
    const dz = SCAN_DIRS_Z[dir] ?? 0;
    const yaw = Math.atan2(-dx, -dz);
    if (this.cover.add(x, y, z, yaw, high ? 'high' : 'low', cell)) this.coverFound++;
  }

  /**
   * Hand walkable cells their bucket's two numbers, up to `left` units' worth.
   *
   * Budgeted like everything else: a hundred thousand cells in one tick is a 6 ms spike, which
   * is what this pass cost on Foundry before it was charged for. Returns what it spent.
   */
  private spreadOntoCells(left: number): number {
    const nav = this.nav;
    const end = Math.min(nav.cellCount, this.spreadAt + left * SPREAD_PER_UNIT);
    for (let cell = this.spreadAt; cell < end; cell++) {
      if (!nav.isWalkable(cell)) continue;
      const bucket = this.bucketOf(cell);
      this.exposure[cell] = this.bucketExposure[bucket] ?? 0;
      this.traffic[cell] = Math.min(1, this.bucketRoutes[bucket] ?? 0);
    }
    const spent = Math.ceil((end - this.spreadAt) / SPREAD_PER_UNIT);
    this.spreadAt = end;
    return Math.max(1, spent);
  }

  /** Median exposure over the buckets that hold something walkable. */
  private median(): number {
    const values: number[] = [];
    for (let i = 0; i < this.bucketCount; i++) {
      if ((this.sample[i] ?? -1) >= 0) values.push(this.bucketExposure[i] ?? 0);
    }
    if (values.length === 0) return 0;
    values.sort((x, y) => x - y);
    const mid = values.length >> 1;
    if (values.length % 2 === 1) return values[mid] ?? 0;
    return ((values[mid - 1] ?? 0) + (values[mid] ?? 0)) / 2;
  }

  private highest(of: Float32Array): number {
    let top = 0;
    for (let i = 0; i < of.length; i++) {
      const value = of[i] ?? 0;
      if (value > top) top = value;
    }
    return Math.min(1, top);
  }
  //#endregion
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * A step through `count` lattice points that visits each of them once, in a scattered order.
 *
 * Any stride coprime with `count` is a permutation of it, so the scan still ends having
 * looked at everything exactly once and the budget it spends is unchanged. The golden ratio
 * is the choice that keeps consecutive points as far apart as they can be kept, which is what
 * spreads the cover slots over the map rather than down one strip of it.
 */
function scatterStride(count: number): number {
  if (count < 3) return 1;
  let stride = Math.max(2, Math.round(count * 0.6180339887));
  // Walk up to a coprime. One of the first few always is, so this is a handful of steps.
  for (let tries = 0; tries < count; tries++) {
    let a = stride;
    let b = count;
    while (b !== 0) {
      const t = a % b;
      a = b;
      b = t;
    }
    if (a === 1) return stride;
    stride = (stride % (count - 1)) + 1;
  }
  return 1;
}
/**
 * The analysis's own path client.
 *
 * It owns a `Path` because `Pathfinder` writes a smoothed route into one, and the analysis then
 * reads the **raw** cells instead; the smoothed waypoints are thrown away.
 */
class AnalysisPathClient implements PathClient {
  readonly pathClientId = -1;
  readonly path = new Path();
  /** The search answered, whether or not it found a way. */
  found = false;
  reachable = false;

  onPathReady(found: boolean): void {
    this.found = true;
    this.reachable = found;
  }
}
//#endregion
