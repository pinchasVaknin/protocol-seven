/**
 * A* over the navmesh grid, with string-pulled smoothing (brief S6.5 / S6.6).
 *
 * Two properties matter more than the search itself.
 *
 * **It is resumable.** S6.6 requires a cap on A* node expansions per tick with the
 * overflow deferred, and you cannot defer a search that only exists inside one function
 * call. So the open set, the came-from chain and the score arrays live on the instance,
 * `begin` seeds a search and `expand(budget)` pushes it forward by at most `budget`
 * nodes, returning RUNNING when it has more to do. A search that needs 3000 expansions
 * costs eight quiet ticks instead of one 12 ms spike — and a bot that gets its path
 * 130 ms late is invisible, which is the whole trade S6.6 is asking for.
 *
 * **Only one search runs at a time.** That is what lets the working set be a single
 * allocation rather than one per bot: ten bots replanning at 3 Hz is thirty searches a
 * second, which is three per tick if they all landed together and they never do, because
 * `AiScheduler` staggers the requests. Requests queue; a client that asks again while
 * still queued replaces its own entry rather than adding a second.
 *
 * Scores are stamped rather than cleared. Clearing three arrays of 8000 floats per search
 * is cheap but it is not free, and it is exactly the sort of cost that shows up as a
 * sawtooth in a ten-minute soak.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { NAV_DIRS, type NavGrid } from '../world/Navmesh';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export const enum SearchState {
  Idle = 0,
  Running = 1,
  Found = 2,
  Failed = 3,
}

export interface PathClient {
  /** Entity id, for the debug read-out and for de-duplicating queued requests. */
  readonly pathClientId: number;
  readonly path: Path;
  /**
   * What open ground costs this client's route, per unit of exposure (S5c-C).
   *
   * Absent is 0, and 0 is the search as it was before the stage, bit for bit: the multiplier
   * is exactly 1 and the arithmetic is untouched. The cinematic's route planner and the mode
   * panel are path clients too, and neither wants an opinion about cover.
   */
  readonly caution?: number;
  /** The same for ground the rest of the map walks through (S5c-C). Absent is 0. */
  readonly avoidTraffic?: number;
  /** Called on the tick the search finished, before the bot's next steering tick. */
  onPathReady(found: boolean): void;
}

interface QueuedRequest {
  client: PathClient | null;
  start: number;
  goal: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Waypoints a smoothed path may hold. Well past the diagonal of any M4 map at 0.5 m. */
export const MAX_WAYPOINTS = 64;

/**
 * What a mantle costs A*, in metres of equivalent ground (M8).
 *
 * The vault itself is 0.4 s and a bot loses a little more lining up, so call it half a
 * second at ~6.9 m/s sprint. Charging it in metres rather than as an abstract penalty
 * keeps the heuristic admissible — octile distance never overestimates a path whose edges
 * all cost at least their length.
 */
const CLIMB_COST_METRES = 3.5;

/**
 * What a squeeze costs A*, in the same metres.
 *
 * A cell whose standing point had to move off its centre is a cell a body only just fits in:
 * half a metre of ground with a wall inside the far half of it. The bake is right to keep it,
 * because sometimes it is a staircase and the only way up, but a bot that takes one as an
 * ordinary shortcut walks the whole route with its shoulder on the wall, and the bench counted
 * that as bots stuck twice as often on Dunes and Depot.
 *
 * A metre is two cells of open ground, so a squeeze that saves a step or two is not worth it
 * and a squeeze that is the only route still is. Charged as an addition, so every edge still
 * costs at least its own length and the octile heuristic stays admissible.
 */
const TIGHT_COST_METRES = 2.5;

/** How many outstanding requests are held. One per bot plus slack. */
const QUEUE_CAPACITY = 32;

/**
 * How much more exposed a straightened line may be than the cells it replaces (S5c-C).
 *
 * String pulling is what makes a bot walk rather than follow a grid, and it is also what can
 * undo the detour `caution` just paid for: the search went round the open middle and the
 * straight line goes back through it. A little slack, because a route that hugged the wall for
 * one cell should not pin the whole leg to the staircase.
 */
const SHORTCUT_EXPOSURE_RATIO = 1.15;

/** Metres between exposure samples along a candidate shortcut (S5c-C). */
const SHORTCUT_SAMPLE_METRES = 1;
//#endregion

// ========================================= CLASS Path ========================================= \\
//#region Class Path
/**
 * A smoothed path, owned by its client and rewritten in place.
 *
 * `serial` is what makes a stale result harmless: the client bumps it on every request,
 * and a path written with an older serial is discarded rather than followed.
 */
export class Path {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly x = new Float32Array(MAX_WAYPOINTS);
  readonly y = new Float32Array(MAX_WAYPOINTS);
  readonly z = new Float32Array(MAX_WAYPOINTS);
  count = 0;
  /** Waypoint the follower is currently steering toward. */
  cursor = 0;
  /** Grid cell the path was built toward, for "is my goal still current" tests. */
  goalIndex = -1;
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  get complete(): boolean {
    return this.count > 0 && this.cursor >= this.count;
  }

  get active(): boolean {
    return this.count > 0 && this.cursor < this.count;
  }

  clear(): void {
    this.count = 0;
    this.cursor = 0;
    this.goalIndex = -1;
  }

  /** Straight-line remaining distance through the waypoints from `fromX/fromZ`. */
  remainingDistance(fromX: number, fromZ: number): number {
    if (!this.active) return 0;
    let px = fromX;
    let pz = fromZ;
    let total = 0;
    for (let i = this.cursor; i < this.count; i++) {
      const wx = this.x[i] ?? px;
      const wz = this.z[i] ?? pz;
      total += Math.hypot(wx - px, wz - pz);
      px = wx;
      pz = wz;
    }
    return total;
  }
  //#endregion
}
//#endregion

// ====================================== CLASS Pathfinder ====================================== \\
//#region Class Pathfinder
export class Pathfinder {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  /** Nodes expanded during the current tick. Reset by `beginTick`. */
  nodesThisTick = 0;
  /** Requests still queued at the end of the last tick. Instrumentation (S7). */
  deferredRequests = 0;
  /** Cumulative count of ticks that ran out of budget with work left. */
  budgetExhaustedTicks = 0;
  /** Worst nodes-per-tick seen since the last reset. */
  worstNodesPerTick = 0;
  searchesCompleted = 0;
  searchesFailed = 0;

  private readonly grid: NavGrid;
  private readonly stepHeight: number;
  private readonly maxDrop: number;

  private readonly gScore: Float32Array;
  private readonly fScore: Float32Array;
  private readonly cameFrom: Int32Array;
  private readonly stamp: Int32Array;
  /** 1 = in the open heap, 2 = closed. Only meaningful when `stamp` is current. */
  private readonly nodeState: Uint8Array;
  private readonly heap: Int32Array;
  /**
   * Where each node sits in `heap`, or 0 for a node that is not in it (2026-12-20).
   *
   * This is what makes `heapUpdate` a decrease-key rather than a search. Index 0 is never a
   * heap position -- the root is 1 -- so it doubles as "not in the open set", the same trick
   * `smallerChild` already plays with its return value.
   *
   * Reset per node by `touch`, alongside every other per-search array, so a position left over
   * from the previous search cannot be mistaken for a live one.
   */
  private readonly heapIndex: Int32Array;
  private readonly rawPath: Int32Array;
  /** Cells the last finished search traced, for `visitRawPath` (S5c-A). */
  private rawCount = 0;
  private stampCounter = 0;
  private heapCount = 0;

  private readonly queue: QueuedRequest[] = [];
  private queueCount = 0;

  /**
   * Per-cell exposure and traffic from map analysis, 0..1 (S5c-C).
   *
   * Null until `setCosts`, and null is flat ground: every multiplier is 1, so a map nobody
   * analysed searches exactly as it did before the stage however cautious the client is.
   */
  private exposure: Float32Array | null = null;
  private traffic: Float32Array | null = null;
  /** The active search's weights, latched in `beginNext` so one route is costed one way. */
  private caution = 0;
  private avoidTraffic = 0;

  private state: SearchState = SearchState.Idle;
  private activeClient: PathClient | null = null;
  private activeStart = -1;
  private activeGoal = -1;
  private expansionsThisSearch = 0;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(grid: NavGrid, stepHeight: number, maxDrop: number) {
    this.grid = grid;
    this.stepHeight = stepHeight;
    this.maxDrop = maxDrop;
    const n = grid.cellCount;
    this.gScore = new Float32Array(n);
    this.fScore = new Float32Array(n);
    this.cameFrom = new Int32Array(n);
    this.stamp = new Int32Array(n);
    this.nodeState = new Uint8Array(n);
    this.heap = new Int32Array(n + 1);
    this.heapIndex = new Int32Array(n);
    this.rawPath = new Int32Array(n);
    for (let i = 0; i < QUEUE_CAPACITY; i++) this.queue.push({ client: null, start: -1, goal: -1 });
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  get busy(): boolean {
    return this.state === SearchState.Running;
  }

  get pending(): number {
    return this.queueCount;
  }

  /**
   * Queue a search. Replaces this client's outstanding request if it has one, so a bot
   * that changes its mind twice in a second never has two searches owed to it.
   */
  request(client: PathClient, startIndex: number, goalIndex: number): void {
    if (startIndex < 0 || goalIndex < 0) {
      client.onPathReady(false);
      return;
    }
    for (let i = 0; i < this.queueCount; i++) {
      const entry = this.queue[i];
      if (entry === undefined || entry.client !== client) continue;
      entry.start = startIndex;
      entry.goal = goalIndex;
      return;
    }
    if (this.queueCount >= QUEUE_CAPACITY) {
      // The queue only fills if every bot asked on the same tick and none has been
      // served yet. Dropping the newest is right: it will ask again in 300 ms.
      this.deferredRequests++;
      return;
    }
    const slot = this.queue[this.queueCount];
    if (slot === undefined) return;
    slot.client = client;
    slot.start = startIndex;
    slot.goal = goalIndex;
    this.queueCount++;
  }

  /**
   * Walk the raw cells of the search that just finished, start to goal (S5c-A).
   *
   * The smoothed waypoints a client gets are a route to walk; the raw cells are the route the
   * graph actually took, which is what map analysis counts traffic over. Valid from inside
   * `onPathReady` until the next search is served, and read-only: the callback gets cell
   * indices and the array stays the pathfinder's.
   */
  visitRawPath(visit: (cell: number) => void): void {
    for (let i = 0; i < this.rawCount; i++) {
      visit(this.rawPath[i] ?? 0);
    }
  }

  /** Drop a client's queued request and abandon its search if it is the active one. */
  cancel(client: PathClient): void {
    for (let i = 0; i < this.queueCount; i++) {
      const entry = this.queue[i];
      if (entry === undefined || entry.client !== client) continue;
      const last = this.queue[this.queueCount - 1];
      if (last !== undefined) {
        entry.client = last.client;
        entry.start = last.start;
        entry.goal = last.goal;
      }
      this.queueCount--;
      break;
    }
    if (this.activeClient === client) {
      this.activeClient = null;
      this.state = SearchState.Idle;
    }
  }

  /**
   * Hand the search the two fields map analysis measured, or null to forget them (S5c-C).
   *
   * Held by reference rather than copied: the analysis owns the arrays, fills them once and
   * then never writes them again, and a copy per map would be two more allocations for
   * nothing.
   */
  setCosts(exposure: Float32Array | null, traffic: Float32Array | null): void {
    this.exposure = exposure;
    this.traffic = traffic;
  }

  resetCounters(): void {
    this.worstNodesPerTick = 0;
    this.budgetExhaustedTicks = 0;
    this.searchesCompleted = 0;
    this.searchesFailed = 0;
  }

  /**
   * Spend up to `nodeBudget` expansions across the active search and any queued ones.
   * Called once per sim tick by `AiScheduler`.
   */
  step(nodeBudget: number): void {
    this.nodesThisTick = 0;
    let budget = nodeBudget;

    while (budget > 0) {
      if (this.state !== SearchState.Running && !this.beginNext()) break;
      // A search whose start is its goal is found before it begins. Expanding it would meet an
      // empty heap and call it failed.
      const spent = this.state === SearchState.Running ? this.expand(budget) : 0;
      budget -= spent;
      this.nodesThisTick += spent;
      if (this.state === SearchState.Running) break;
      this.finishActive();
    }

    if (this.nodesThisTick > this.worstNodesPerTick) this.worstNodesPerTick = this.nodesThisTick;
    this.deferredRequests = this.queueCount + (this.state === SearchState.Running ? 1 : 0);
    if (this.deferredRequests > 0 && budget <= 0) this.budgetExhaustedTicks++;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private beginNext(): boolean {
    if (this.queueCount === 0) return false;
    const entry = this.queue[0];
    if (entry === undefined || entry.client === null) {
      this.queueCount = 0;
      return false;
    }
    const client = entry.client;
    const start = entry.start;
    const goal = entry.goal;

    // Shift the queue down. It holds at most one entry per bot, so this is a handful.
    for (let i = 1; i < this.queueCount; i++) {
      const src = this.queue[i];
      const dst = this.queue[i - 1];
      if (src === undefined || dst === undefined) continue;
      dst.client = src.client;
      dst.start = src.start;
      dst.goal = src.goal;
    }
    this.queueCount--;
    const tail = this.queue[this.queueCount];
    if (tail !== undefined) tail.client = null;

    this.activeClient = client;
    this.activeStart = start;
    this.activeGoal = goal;
    // Latched for the whole search: a bot that changes state halfway through would otherwise
    // get a route whose first half avoided the open ground its second half walks across.
    this.caution = client.caution ?? 0;
    this.avoidTraffic = client.avoidTraffic ?? 0;
    this.expansionsThisSearch = 0;
    this.stampCounter++;
    this.heapCount = 0;

    if (start === goal) {
      this.state = SearchState.Found;
      return true;
    }

    this.touch(start);
    this.gScore[start] = 0;
    this.fScore[start] = this.heuristic(start, goal);
    this.nodeState[start] = 1;
    this.heapPush(start);
    this.state = SearchState.Running;
    return true;
  }

  /** Expand at most `budget` nodes. Returns how many were actually expanded. */
  private expand(budget: number): number {
    const goal = this.activeGoal;
    let spent = 0;

    while (spent < budget) {
      if (this.heapCount === 0) {
        this.state = SearchState.Failed;
        return spent;
      }
      const current = this.heapPop();
      if (current === goal) {
        this.state = SearchState.Found;
        return spent;
      }
      this.nodeState[current] = 2;
      spent++;
      this.expansionsThisSearch++;

      const gHere = this.gScore[current] ?? 0;
      for (let d = 0; d < 8; d++) this.expandNeighbour(current, d, gHere, goal);
    }
    return spent;
  }

  /**
   * One of the eight edges out of `current`: cost it, and open or improve the node it leads to.
   *
   * Climbing costs more than flat ground so a bot prefers the ramp to the step when both reach
   * the same place, which reads as picking the sensible route.
   */
  private expandNeighbour(current: number, d: number, gHere: number, goal: number): void {
    const grid = this.grid;
    const dir = NAV_DIRS[d];
    if (dir === undefined) return;
    // The grid resolves which *layer* of the neighbour column the link lands on, so
    // stepping onto a catwalk and walking underneath it are different edges.
    const next = grid.neighbour(current, d);
    if (next < 0) return;
    this.touch(next);
    if (this.nodeState[next] === 2) return;

    const rise = Math.abs((grid.height[next] ?? 0) - (grid.height[current] ?? 0));
    // A mantle is roughly half a second of not moving and not shooting (M8). Charged
    // as the distance a sprint would have covered in that time, so A* trades a climb
    // against a detour in the same units — which is what makes a bot walk round to the
    // gantry stair when it is close and haul itself up a container when it is not.
    const climb = grid.isClimb(current, d) ? CLIMB_COST_METRES : 0;
    // And a cell a body only just fits in is paid for, so it is a route and not a shortcut.
    const tight = (grid.fitAt[next] ?? 0) !== 0 ? TIGHT_COST_METRES : 0;
    const cost =
      dir.cost * grid.cellSize * this.terrainMultiplier(next) + rise * 1.5 + climb + tight;
    const tentative = gHere + cost;
    if (this.nodeState[next] === 1 && tentative >= (this.gScore[next] ?? Infinity)) return;

    this.cameFrom[next] = current;
    this.gScore[next] = tentative;
    this.fScore[next] = tentative + this.heuristic(next, goal);
    if (this.nodeState[next] === 1) {
      this.heapUpdate(next);
    } else {
      this.nodeState[next] = 1;
      this.heapPush(next);
    }
  }

  private finishActive(): void {
    const client = this.activeClient;
    this.activeClient = null;
    const found = this.state === SearchState.Found;
    this.state = SearchState.Idle;
    if (client === null) return;

    if (!found) {
      this.searchesFailed++;
      client.path.clear();
      client.onPathReady(false);
      return;
    }

    const raw = this.reconstruct();
    this.smooth(client.path, raw);
    client.path.goalIndex = this.activeGoal;
    this.searchesCompleted++;
    client.onPathReady(client.path.count > 0);
  }

  /** Walk the came-from chain back from the goal, writing it forward into `rawPath`. */
  private reconstruct(): number {
    let node = this.activeGoal;
    let n = 0;
    const cap = this.rawPath.length;
    while (node !== this.activeStart && n < cap) {
      this.rawPath[n++] = node;
      const prev = this.cameFrom[node] ?? -1;
      if (prev < 0) break;
      node = prev;
    }
    if (n < cap) this.rawPath[n++] = this.activeStart;
    this.rawCount = n;
    // Reverse in place: the chain was built goal-first.
    for (let i = 0, j = n - 1; i < j; i++, j--) {
      const tmp = this.rawPath[i] ?? 0;
      this.rawPath[i] = this.rawPath[j] ?? 0;
      this.rawPath[j] = tmp;
    }
    return n;
  }

  /**
   * String pulling: keep an anchor and advance a probe as long as the straight line from
   * the anchor is walkable. The last cell that still worked becomes a waypoint.
   *
   * A grid path is a staircase; a bot following it looks like it is following a grid. This
   * is the difference between "the AI moves" and "the AI walks somewhere".
   */
  private smooth(path: Path, rawCount: number): void {
    path.clear();
    if (rawCount === 0) return;

    let anchor = this.rawPath[0] ?? 0;
    let anchorAt = 0;
    let probe = 1;
    let lastGood = anchor;
    let lastGoodAt = 0;

    while (probe < rawCount && path.count < MAX_WAYPOINTS - 1) {
      const candidate = this.rawPath[probe] ?? anchor;
      if (this.canStraighten(anchor, candidate, anchorAt, probe)) {
        lastGood = candidate;
        lastGoodAt = probe;
        probe++;
        continue;
      }
      // The line broke: commit the last reachable cell and restart from there.
      if (lastGood === anchor) {
        // Adjacent cell not line-reachable (a diagonal squeeze); take it directly.
        lastGood = candidate;
        lastGoodAt = probe;
        probe++;
      }
      this.pushWaypoint(path, lastGood);
      anchor = lastGood;
      anchorAt = lastGoodAt;
    }

    const goal = this.rawPath[rawCount - 1] ?? anchor;
    if (path.count === 0 || anchor !== goal) this.pushWaypoint(path, goal);
  }

  private pushWaypoint(path: Path, cell: number): void {
    if (path.count >= MAX_WAYPOINTS) return;
    const grid = this.grid;
    const i = path.count;
    path.x[i] = grid.pointX(cell);
    path.y[i] = grid.heightAt(cell);
    path.z[i] = grid.pointZ(cell);
    path.count++;
  }

  /**
   * What the ground at `cell` multiplies a step by: 1 under cover, more in the open (S5c-C).
   *
   * Never below 1, and that is the whole reason this is a multiplier rather than a discount:
   * every edge still costs at least its own length, so the octile heuristic stays admissible
   * and A* keeps the guarantee that it cannot be talked out of a route it has already proved.
   */
  private terrainMultiplier(cell: number): number {
    let extra = 0;
    const exposure = this.exposure;
    if (this.caution > 0 && exposure !== null) extra += this.caution * (exposure[cell] ?? 0);
    const traffic = this.traffic;
    if (this.avoidTraffic > 0 && traffic !== null) extra += this.avoidTraffic * (traffic[cell] ?? 0);
    return 1 + extra;
  }

  /**
   * Whether the smoother may replace the raw cells `fromAt..toAt` with one straight line.
   *
   * Walkable is the old question and still the first one. The second only exists for a
   * cautious client: a shortcut that is markedly more exposed than the cells it replaces is
   * the search's own detour being thrown away, so it is refused and the corner becomes a
   * waypoint. A sample that lands off the mesh counts as fully exposed — it is not somewhere
   * cover can be claimed.
   */
  private canStraighten(from: number, to: number, fromAt: number, toAt: number): boolean {
    if (!this.grid.lineWalkable(from, to, this.stepHeight, this.maxDrop)) return false;
    if (this.caution <= 0 || this.exposure === null) return true;
    return this.lineExposure(from, to) <= SHORTCUT_EXPOSURE_RATIO * this.rawExposure(fromAt, toAt);
  }

  /** Mean exposure of the raw cells `fromAt..toAt`: the route a shortcut would replace. */
  private rawExposure(fromAt: number, toAt: number): number {
    const exposure = this.exposure;
    if (exposure === null || toAt < fromAt) return 0;
    let total = 0;
    for (let i = fromAt; i <= toAt; i++) total += exposure[this.rawPath[i] ?? 0] ?? 0;
    return total / (toAt - fromAt + 1);
  }

  /** Mean exposure along the straight line between two cells, one sample per metre. */
  private lineExposure(from: number, to: number): number {
    const grid = this.grid;
    const exposure = this.exposure;
    if (exposure === null) return 0;
    const x0 = grid.pointX(from);
    const z0 = grid.pointZ(from);
    const y0 = grid.heightAt(from);
    const dx = grid.pointX(to) - x0;
    const dz = grid.pointZ(to) - z0;
    const dy = grid.heightAt(to) - y0;
    const steps = Math.max(1, Math.round(Math.hypot(dx, dz) / SHORTCUT_SAMPLE_METRES));
    let total = 0;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const cell = grid.cellAtY(x0 + dx * t, y0 + dy * t, z0 + dz * t);
      total += cell < 0 ? 1 : (exposure[cell] ?? 0);
    }
    return total / (steps + 1);
  }

  /** Octile distance, scaled to metres. Admissible for 8-connected movement. */
  private heuristic(from: number, to: number): number {
    const grid = this.grid;
    const dx = Math.abs(grid.indexOfX(from) - grid.indexOfX(to));
    const dz = Math.abs(grid.indexOfZ(from) - grid.indexOfZ(to));
    const lo = dx < dz ? dx : dz;
    const hi = dx < dz ? dz : dx;
    return (hi + (Math.SQRT2 - 1) * lo) * grid.cellSize;
  }

  /** Bring a node's score slots into the current search epoch without clearing arrays. */
  private touch(node: number): void {
    if (this.stamp[node] === this.stampCounter) return;
    this.stamp[node] = this.stampCounter;
    this.gScore[node] = Infinity;
    this.fScore[node] = Infinity;
    this.cameFrom[node] = -1;
    this.nodeState[node] = 0;
    this.heapIndex[node] = 0;
  }

  /**
   * Push onto the open set, which is a binary min-heap over `fScore` rooted at index 1.
   *
   * Hand-written rather than a library structure because it lives on the instance beside the
   * score arrays and must not allocate: one search at a time means one heap for the lifetime
   * of the match. `heapIndex` is the inverse map, and every write to `heap` below has a write
   * to it beside the one that moved the node -- that pairing is the whole invariant.
   */
  private heapPush(node: number): void {
    const i = ++this.heapCount;
    this.heap[i] = node;
    // `heapSiftUp` finishes by recording wherever the node came to rest, so the position this
    // line implies is written by the call below rather than here.
    this.heapSiftUp(i);
  }

  private heapPop(): number {
    const top = this.heap[1] ?? 0;
    const last = this.heap[this.heapCount] ?? 0;
    this.heapCount--;
    // Read `last` first and clear `top` second: on the last node in the heap they are the same
    // node, and the clear has to be the write that survives.
    this.heapIndex[top] = 0;
    if (this.heapCount > 0) {
      this.heap[1] = last;
      this.heapSiftDown(1);
    }
    return top;
  }

  /**
   * A node's score improved; it can only need to move up (2026-12-20).
   *
   * This read `heap` from the root until it found the node, which is the one line in the
   * search that did not scale. A CPU profile of 18,000 ticks of a ten-bot TDM put **19.2% of
   * the whole server** in here, against 21.7% in `expandNeighbour`, which is the actual work:
   * the scan cost nearly as much as costing all eight edges out of every node expanded.
   * Instrumented over two matches it ran 462,635 times, over a mean open set of 344 nodes,
   * finding its node at index 188 -- **87 million array comparisons** to recover an index the
   * heap could have been carrying all along.
   *
   * With `heapIndex` it is O(log n), and the order nodes leave the heap is unchanged, so every
   * route this returns is the one it returned before, cell for cell.
   *
   * The guard is the invariant rather than caution: `heapIndex` is meaningful only for a node
   * `touch` has seen this search, and `expandNeighbour` reaches this only for a node whose
   * state is already 1 -- open, therefore pushed. Checking that the position really holds this
   * node keeps the method total if that ever stops being true, which the old scan did by
   * accident when it simply found nothing.
   */
  private heapUpdate(node: number): void {
    const i = this.heapIndex[node] ?? 0;
    if (i > 0 && this.heap[i] === node) this.heapSiftUp(i);
  }

  private heapSiftUp(from: number): void {
    let i = from;
    const node = this.heap[i] ?? 0;
    const score = this.fScore[node] ?? 0;
    while (i > 1) {
      const parent = i >> 1;
      const pNode = this.heap[parent] ?? 0;
      if ((this.fScore[pNode] ?? 0) <= score) break;
      this.heap[i] = pNode;
      this.heapIndex[pNode] = i;
      i = parent;
    }
    this.heap[i] = node;
    this.heapIndex[node] = i;
  }

  private heapSiftDown(from: number): void {
    let i = from;
    const node = this.heap[i] ?? 0;
    const score = this.fScore[node] ?? 0;
    for (;;) {
      const child = this.smallerChild(i);
      if (child === 0) break;
      const cNode = this.heap[child] ?? 0;
      if ((this.fScore[cNode] ?? 0) >= score) break;
      this.heap[i] = cNode;
      this.heapIndex[cNode] = i;
      i = child;
    }
    this.heap[i] = node;
    this.heapIndex[node] = i;
  }

  /**
   * The index of `i`'s cheaper child, or 0 when it has none.
   *
   * Zero is never a heap index — the root is 1 — so it serves as the absence, which keeps the
   * sift loop above a comparison and a swap with no nesting of its own.
   */
  private smallerChild(i: number): number {
    const child = i << 1;
    if (child > this.heapCount) return 0;
    const rightChild = child + 1;
    if (rightChild <= this.heapCount) {
      const l = this.heap[child] ?? 0;
      const r = this.heap[rightChild] ?? 0;
      if ((this.fScore[r] ?? 0) < (this.fScore[l] ?? 0)) return rightChild;
    }
    return child;
  }
  //#endregion
}
//#endregion
