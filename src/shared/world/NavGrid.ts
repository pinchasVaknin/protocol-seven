/**
 * The navmesh structure and its queries. The bake that fills it lives in `NavBake.ts`;
 * `Navmesh.ts` is the barrel both are consumed through.
 *
 * A uniform grid in XZ at ~0.5 m. Walkability comes from the **same** capsule-versus-
 * oriented-box test movement uses, so a cell the navmesh calls walkable is a cell the
 * capsule provably fits in — the navmesh cannot disagree with collision, because it asks
 * collision.
 *
 * **Columns carry up to `layers` surfaces.** M1-M3 kept one height per XZ cell and
 * said so: the grey-box room has no place where two walkable surfaces genuinely overlap,
 * and PLAN.md recorded that M4's real maps would. Foundry's catwalks run directly over
 * walkable floor, so a column now holds the ground *and* the deck above it, and a node is
 * `layer * columnCount + iz * dimX + ix`. `indexOfX` / `indexOfZ` mod the layer out, so
 * every consumer that only cares where a node is in plan is unchanged.
 *
 * **Connectivity is directional, and it chooses a layer.** Two adjacent walkable surfaces
 * are linked only if the height difference is something the movement system can actually
 * cross: up to `stepHeight` climbing (silent step-up) and `maxDrop` descending (ground
 * snap). Where a neighbour column offers two surfaces the nearer one wins. A catwalk edge
 * over open floor is 4 m above it and therefore has no link at all, which is what stops a
 * bot walking off it; the ramps *are* linked, because half a metre of a 24 degree ramp is
 * 0.22 m.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { Vec3Lit } from './maps/types';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface NavBakeOptions {
  readonly cellSize: number;
  readonly capsuleRadius: number;
  readonly standHeight: number;
  /** Climb a bot's movement can absorb silently, metres. */
  readonly stepHeight: number;
  /** Descent a bot may take without it reading as a fall, metres. */
  readonly maxDrop: number;
  /**
   * M8. The tallest ledge a mantle can take, metres. Rises above `stepHeight` and at or
   * below this become **climb links**: real edges in the graph that cost more and that the
   * bot brain crosses by pressing jump. Zero disables them entirely.
   */
  readonly mantleHeight: number;
  /**
   * M8. The tallest **deliberate drop** a bot may step off, metres. Zero disables them.
   *
   * Climb links without drop links are a trap in the literal sense: a bot that mantles onto
   * a container has an inbound edge and no outbound one, so it patrols up there once and
   * stands on it for the rest of the match. The two features are one feature and are
   * enabled together.
   *
   * Kept well below a catwalk's height on purpose. Foundry's deck edge is 4 m over open
   * floor and is deliberately unlinked so bots do not walk off it — that stays true.
   */
  readonly dropHeight: number;
  /** cos of the steepest walkable slope. */
  readonly minGroundY: number;
  /** Reachability seeds. Anything not connected to one of these is discarded. */
  readonly seeds: readonly Vec3Lit[];
  /** M8. Walkable surfaces per column, 1..`NAV_MAX_LAYERS`. */
  readonly layers: number;
  /**
   * Whether a cell is measured as the body that would stand in it rather than as its centre.
   *
   * Three readings change together, because they are one question asked three times: is the
   * body in this cell, is it obstructed, and can it walk to the next one. The cell's standing
   * point may leave the centre (`NAV_FIT_POINTS`), clearance is asked from `stepHeight` up
   * rather than from the feet, and a rise on a continuous slope is measured against the slope
   * limit instead of the step window, which also lets a diagonal stand on a clear corner
   * rather than on both of its orthogonals.
   *
   * Opt-in per map, for the same reason `navClimb` is: it is a different graph, and the
   * hand-built maps were tuned against the one they have. On Dunes and Depot the extra ground
   * beside walls doubled how often the bench caught a bot stuck, with nothing gained -- they
   * have ramps, not stairs. An imported map has no such history and asks for it.
   */
  readonly asBody: boolean;
}

export interface NavBakeStats {
  /** Nodes in the grid: columns times layers. */
  cells: number;
  walkable: number;
  /** Nodes that passed the geometry tests but were pruned as unreachable. */
  pruned: number;
  links: number;
  bakeMs: number;
  /** Columns carrying more than one walkable surface once the prune has run. */
  stacked: number;
  /** M8. Of `links`, how many are mantles rather than walks. */
  climbLinks: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Neighbour offsets. 0-3 orthogonal, 4-7 diagonal; diagonals need both orthogonals. */
export const NAV_DIRS: readonly Readonly<{ dx: number; dz: number; cost: number }>[] = [
  { dx: 1, dz: 0, cost: 1 },
  { dx: -1, dz: 0, cost: 1 },
  { dx: 0, dz: 1, cost: 1 },
  { dx: 0, dz: -1, cost: 1 },
  { dx: 1, dz: 1, cost: Math.SQRT2 },
  { dx: 1, dz: -1, cost: Math.SQRT2 },
  { dx: -1, dz: 1, cost: Math.SQRT2 },
  { dx: -1, dz: -1, cost: Math.SQRT2 },
];

/** Which orthogonal links a diagonal depends on, so corners are never cut. */
export const DIAGONAL_DEPS: readonly Readonly<[number, number]>[] = [
  [0, 2],
  [0, 3],
  [1, 2],
  [1, 3],
];

/**
 * Walkable surfaces one XZ column may carry, by default.
 *
 * Two, because that is what Foundry needs and what a 3-lane map with a catwalk deck
 * *means*: the floor, and the thing over it. Depot asks for three — the yard, a container
 * roof, and the gantry above both — and pays for it in bake time and memory, so it is a
 * per-map number from M8 rather than a constant every map is taxed by.
 */
/**
 * Where in a cell a body may be standing, as (dx, dz) fractions of the cell size.
 *
 * A cell is half a metre of ground and a body is 0.70 m across, so a body in a cell is not a
 * body at its centre. Whether that centre falls in a corridor's clear strip or a quarter of a
 * metre off a wall depends on where the grid's lines fell rather than on the map, and asking
 * about the centre alone threw away ground a body stands on: adjacent cells of one staircase a
 * metre wide came out alternately walkable and blocked, which left a hole in the middle of the
 * flight and the floor above it with no walkable cell at all.
 *
 * So the bake tries these in order and records the one that fitted in `fitAt`, and `pointX` and
 * `pointZ` give it back. The centre is index 0, so a cell that fits there is unchanged and
 * costs nothing extra. Everything that wants a place to stand -- a path waypoint, a squad post,
 * a spawn, the intro camera -- has to read the point rather than the centre, or it is handed a
 * position no body can occupy.
 */
export const NAV_FIT_POINTS: readonly number[] = [0, 0, 0.36, 0, -0.36, 0, 0, 0.36, 0, -0.36];

/** How many of those there are, which is what `fitAt` indexes. */
export const NAV_FIT_COUNT = NAV_FIT_POINTS.length / 2;

/**
 * Below this, a surface counts as sloped rather than flat.
 *
 * A box's top is exactly 1 and a ramp's is the cosine of its tilt, so anything short of one
 * is a slope. The margin is for the float arithmetic that put it there, not for a tolerance:
 * a surface at 0.9999 is flat ground and gets no slope allowance.
 */
export const NAV_SLOPED = 0.9995;

export const NAV_DEFAULT_LAYERS = 2;

/**
 * The ceiling. `linkLayer` packs `LAYER_BITS` per direction into a Uint16, so a layer
 * index must fit in two bits — four surfaces per column and not one more.
 */
export const NAV_MAX_LAYERS = 4;

const LAYER_BITS = 2;
const LAYER_MASK = (1 << LAYER_BITS) - 1;

/**
 * How much more a metre of height difference counts than a metre in plan, when the nearest
 * walkable node to a position is being chosen.
 *
 * Four, so a surface one cell away at the right height beats the cell directly underfoot at
 * the wrong one. That is what keeps a bot on a catwalk from being snapped to the floor
 * beneath it, and a bot at the bottom of a pit from being snapped to the lip.
 */
const HEIGHT_WEIGHT = 4;

/**
 * How far above or below the asked height a surface may be and still be where that position is.
 *
 * A metre covers feet on a stair or a slope, whose own cell is under half a metre off, and is
 * far short of a storey. Without it a body under the head of a flight, in a column with no
 * floor cell, was answered with the upper floor 3.7 m above it: the path started up there, the
 * body could not follow it, and the replan asked for the same one.
 */
const SNAP_REACH = 1.0;
//#endregion

// ======================================= CLASS NavGrid ======================================== \\
//#region Class NavGrid
export class NavGrid {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly cellSize: number;
  readonly originX: number;
  readonly originZ: number;
  readonly dimX: number;
  readonly dimZ: number;
  readonly layers: number;
  /** Nodes in one layer. A node is `layer * columnCount + iz * dimX + ix`. */
  readonly columnCount: number;

  /** 1 = a bot may stand here. */
  readonly walkable: Uint8Array;
  /** Feet height of the walkable surface, metres. Meaningless where not walkable. */
  readonly height: Float32Array;
  /** Bit k set when this node links to `NAV_DIRS[k]`. Directional. */
  readonly links: Uint8Array;
  /**
   * M8. Bit k set when link k is a **mantle** rather than a walk.
   *
   * A separate word rather than a flag folded into `links`, because every existing
   * consumer of `links` — A*, the string puller, the reachability prune, the debug
   * visualiser — is asking "can I get there", and the answer is yes either way. Only the
   * two places that care *how* read this one.
   */
  readonly climb: Uint8Array;
  /** `LAYER_BITS` per direction: which layer of the neighbour column the link lands on. */
  readonly linkLayer: Uint16Array;
  /** Surface normal Y, for debug colouring and slope-aware steering. */
  readonly normalY: Float32Array;
  /**
   * Which of `NAV_FIT_POINTS` a body stands at in this node. 0, the centre, where it fits.
   *
   * One byte a node rather than two floats, because the answer is one of five places and a
   * float pair would be two more arrays to keep in step with the walk.
   */
  readonly fitAt: Uint8Array;

  readonly stats: NavBakeStats;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(
    cellSize: number,
    originX: number,
    originZ: number,
    dimX: number,
    dimZ: number,
    layers: number,
    stats: NavBakeStats,
  ) {
    this.cellSize = cellSize;
    this.originX = originX;
    this.originZ = originZ;
    this.dimX = dimX;
    this.dimZ = dimZ;
    this.layers = layers;
    this.columnCount = dimX * dimZ;
    const n = this.columnCount * layers;
    this.walkable = new Uint8Array(n);
    this.height = new Float32Array(n);
    this.links = new Uint8Array(n);
    this.climb = new Uint8Array(n);
    this.linkLayer = new Uint16Array(n);
    this.normalY = new Float32Array(n);
    this.fitAt = new Uint8Array(n);
    this.stats = stats;
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** Total nodes. This is what A*'s working arrays are sized against. */
  get cellCount(): number {
    return this.columnCount * this.layers;
  }

  cellX(x: number): number {
    return Math.floor((x - this.originX) / this.cellSize);
  }

  cellZ(z: number): number {
    return Math.floor((z - this.originZ) / this.cellSize);
  }

  centerX(ix: number): number {
    return this.originX + (ix + 0.5) * this.cellSize;
  }

  centerZ(iz: number): number {
    return this.originZ + (iz + 0.5) * this.cellSize;
  }

  /**
   * Where a body stands in this node: its centre, unless the bake had to move off it.
   *
   * This is the one to read for a position. `centerX` is the geometric centre of the cell and
   * stays what it was, for the lattice walks and the searches that are about cells rather than
   * about bodies.
   */
  pointX(node: number): number {
    const at = (this.fitAt[node] ?? 0) * 2;
    return this.centerX(this.indexOfX(node)) + (NAV_FIT_POINTS[at] ?? 0) * this.cellSize;
  }

  pointZ(node: number): number {
    const at = (this.fitAt[node] ?? 0) * 2;
    return this.centerZ(this.indexOfZ(node)) + (NAV_FIT_POINTS[at + 1] ?? 0) * this.cellSize;
  }

  inBounds(ix: number, iz: number): boolean {
    return ix >= 0 && iz >= 0 && ix < this.dimX && iz < this.dimZ;
  }

  /** The ground-layer node of a column. */
  index(ix: number, iz: number): number {
    return iz * this.dimX + ix;
  }

  node(ix: number, iz: number, layer: number): number {
    return layer * this.columnCount + iz * this.dimX + ix;
  }

  layerOf(node: number): number {
    return Math.floor(node / this.columnCount);
  }

  /** The column a node belongs to, i.e. where it is in plan. */
  columnOf(node: number): number {
    return node % this.columnCount;
  }

  indexOfX(node: number): number {
    return (node % this.columnCount) % this.dimX;
  }

  indexOfZ(node: number): number {
    return Math.floor((node % this.columnCount) / this.dimX);
  }

  isWalkable(node: number): boolean {
    return this.walkable[node] === 1;
  }

  heightAt(node: number): number {
    return this.height[node] ?? 0;
  }

  linked(node: number, dir: number): boolean {
    return ((this.links[node] ?? 0) & (1 << dir)) !== 0;
  }

  /** M8. Whether crossing this link needs a mantle. */
  isClimb(node: number, dir: number): boolean {
    return ((this.climb[node] ?? 0) & (1 << dir)) !== 0;
  }

  /** Record which layer of the neighbour column direction `dir` lands on. */
  setLinkLayer(node: number, dir: number, layer: number): void {
    const shift = dir * LAYER_BITS;
    const cleared = (this.linkLayer[node] ?? 0) & ~(LAYER_MASK << shift);
    this.linkLayer[node] = cleared | ((layer & LAYER_MASK) << shift);
  }

  /** The node `dir` leads to from `node`, resolved to its layer, or -1. */
  neighbour(node: number, dir: number): number {
    if (((this.links[node] ?? 0) & (1 << dir)) === 0) return -1;
    const step = NAV_DIRS[dir];
    if (step === undefined) return -1;
    const ix = this.indexOfX(node) + step.dx;
    const iz = this.indexOfZ(node) + step.dz;
    if (!this.inBounds(ix, iz)) return -1;
    const layer = ((this.linkLayer[node] ?? 0) >> (dir * LAYER_BITS)) & LAYER_MASK;
    return this.node(ix, iz, layer);
  }

  /**
   * Lowest walkable surface in the column containing this position, or -1.
   *
   * "Lowest" is the right default for anything asking about ground level, which is what
   * every pre-M4 caller meant. Anything that knows its own height wants `cellAtY`.
   */
  cellAt(x: number, z: number): number {
    const ix = this.cellX(x);
    const iz = this.cellZ(z);
    if (!this.inBounds(ix, iz)) return -1;
    const column = this.index(ix, iz);
    for (let l = 0; l < this.layers; l++) {
      const n = l * this.columnCount + column;
      if (this.walkable[n] === 1) return n;
    }
    return -1;
  }

  /**
   * Walkable surface in this column nearest to `y`, or -1.
   *
   * This is what a bot standing on a catwalk has to ask: the column under its feet also
   * holds the floor four metres below, and answering with that one is how an AI decides it
   * is somewhere it is not.
   */
  cellAtY(x: number, y: number, z: number): number {
    const ix = this.cellX(x);
    const iz = this.cellZ(z);
    if (!this.inBounds(ix, iz)) return -1;
    const column = this.index(ix, iz);
    let best = -1;
    let bestDelta = Infinity;
    for (let l = 0; l < this.layers; l++) {
      const n = l * this.columnCount + column;
      if (this.walkable[n] !== 1) continue;
      const delta = Math.abs((this.height[n] ?? 0) - y);
      if (delta >= bestDelta) continue;
      bestDelta = delta;
      best = n;
    }
    return best;
  }

  /**
   * Nearest walkable node to a world position, searched in expanding square rings.
   *
   * `y` breaks ties by height, which is what keeps a bot on a catwalk from being snapped to
   * the floor beneath it and a bot at the bottom of a pit from being snapped to the lip.
   *
   * Surfaces within `SNAP_REACH` of `y` are looked for first, in this column and then ring by
   * ring. Only when there is none anywhere in range does a surface at any height answer, which
   * is what a body in mid-fall gets.
   *
   * Either search stops at the first ring that offers anything it accepts. A nearer ring is
   * nearer in plan by at least a whole cell, and that is the order the rings are walked in.
   */
  nearestCell(x: number, y: number, z: number, maxRings = 12): number {
    const level = this.nearestWithin(x, y, z, maxRings, SNAP_REACH);
    return level >= 0 ? level : this.nearestWithin(x, y, z, maxRings, Infinity);
  }

  /**
   * Walkable surface in a column reachable from height `fromH`, or -1.
   *
   * The same directional rule the links use: climbing is bounded by step-up, descending by
   * ground snap, and where both layers qualify the nearer one wins.
   */
  layerFrom(
    ix: number,
    iz: number,
    fromH: number,
    stepHeight: number,
    maxDrop: number,
    slopeRise = 0,
  ): number {
    if (!this.inBounds(ix, iz)) return -1;
    const column = this.index(ix, iz);
    let best = -1;
    let bestDelta = Infinity;
    // Up a continuous slope the height between two cells is not a step and not a fall, so
    // `slopeRise` -- the rise the slope limit allows over this much ground -- replaces both
    // limits when it is larger. The caller passes 0 unless the cell it is leaving is sloped,
    // and the slope has to continue into the cell being entered, so a flat floor beside a
    // crate is still a step and still refused. See `slopeRiseFor` in `NavBake`.
    for (let l = 0; l < this.layers; l++) {
      const n = l * this.columnCount + column;
      if (this.walkable[n] !== 1) continue;
      const rise = (this.height[n] ?? 0) - fromH;
      const slope = slopeRise > 0 && (this.normalY[n] ?? 1) < NAV_SLOPED ? slopeRise : 0;
      if (rise > Math.max(stepHeight, slope) || rise < -Math.max(maxDrop, slope)) continue;
      const delta = Math.abs(rise);
      if (delta >= bestDelta) continue;
      bestDelta = delta;
      best = n;
    }
    return best;
  }

  /**
   * A surface in this column that could be **dropped down to** from height `fromH`, or -1.
   *
   * The window is `[-dropHeight, -maxDrop)` — everything below an ordinary ground-snap
   * descent and above the height at which stepping off stops being a route. The *highest*
   * qualifying surface wins, because a bot leaving a container roof should land on the
   * pallet beside it rather than plunge past it to the yard.
   */
  dropFrom(ix: number, iz: number, fromH: number, maxDrop: number, dropHeight: number): number {
    if (dropHeight <= maxDrop || !this.inBounds(ix, iz)) return -1;
    const column = this.index(ix, iz);
    let best = -1;
    let bestHeight = -Infinity;
    for (let l = 0; l < this.layers; l++) {
      const n = l * this.columnCount + column;
      if (this.walkable[n] !== 1) continue;
      const top = this.height[n] ?? 0;
      const fall = fromH - top;
      if (fall <= maxDrop || fall > dropHeight) continue;
      if (top <= bestHeight) continue;
      bestHeight = top;
      best = n;
    }
    return best;
  }

  /**
   * A surface in this column that could be **mantled** onto from height `fromH`, or -1 (M8).
   *
   * The window is deliberately `(stepHeight, mantleHeight]` — open at the bottom, because
   * anything at or below step-up is an ordinary link and this must not shadow it — and the
   * *lowest* qualifying surface wins rather than the nearest, because a bot faced with a
   * crate and a container in the same column should climb the crate.
   *
   * The destination being `walkable` is what makes this honest: that flag was set by the
   * same capsule test movement uses, so a climb link only ever points at somewhere a body
   * provably fits standing up. What it cannot check is whether `Mantle.detectMantle` will
   * find the ledge face from this exact approach, which is why a bot that fails a climb
   * still has `updateStuck` behind it.
   */
  climbFrom(ix: number, iz: number, fromH: number, stepHeight: number, mantleHeight: number): number {
    if (mantleHeight <= stepHeight || !this.inBounds(ix, iz)) return -1;
    const column = this.index(ix, iz);
    let best = -1;
    let bestHeight = Infinity;
    for (let l = 0; l < this.layers; l++) {
      const n = l * this.columnCount + column;
      if (this.walkable[n] !== 1) continue;
      const top = this.height[n] ?? 0;
      const rise = top - fromH;
      if (rise <= stepHeight || rise > mantleHeight) continue;
      if (top >= bestHeight) continue;
      bestHeight = top;
      best = n;
    }
    return best;
  }

  /**
   * Can a bot walk the straight line between two nodes?
   *
   * Used by the string-puller. Samples at half a cell so no column on the line is skipped,
   * and resolves a layer at every sample against the running height — a smoothed path must
   * obey the same height rules the links do, and must not cut from a catwalk to the floor
   * underneath it just because they are one cell apart in plan.
   */
  lineWalkable(fromIndex: number, toIndex: number, stepHeight: number, maxDrop: number): boolean {
    const ax = this.pointX(fromIndex);
    const az = this.pointZ(fromIndex);
    const bx = this.pointX(toIndex);
    const bz = this.pointZ(toIndex);
    const dist = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.ceil((dist / this.cellSize) * 2));
    let prevColumn = this.columnOf(fromIndex);
    let prevH = this.height[fromIndex] ?? 0;

    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const ix = this.cellX(ax + (bx - ax) * t);
      const iz = this.cellZ(az + (bz - az) * t);
      if (!this.inBounds(ix, iz)) return false;
      const column = this.index(ix, iz);
      if (column === prevColumn) continue;
      const node = this.layerFrom(ix, iz, prevH, stepHeight, maxDrop);
      if (node < 0) return false;
      prevColumn = column;
      prevH = this.height[node] ?? 0;
    }
    // The walk has to arrive at the surface that was asked for, not merely above or below it.
    return Math.abs(prevH - (this.height[toIndex] ?? 0)) < 1e-3;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /** `nearestCell`, taking only surfaces within `reach` metres of `y`. */
  private nearestWithin(x: number, y: number, z: number, maxRings: number, reach: number): number {
    const direct = this.cellAtY(x, y, z);
    if (direct >= 0 && Math.abs((this.height[direct] ?? 0) - y) <= reach) return direct;

    for (let ring = 1; ring <= maxRings; ring++) {
      const best = this.bestInRing(ring, x, y, z, reach);
      if (best >= 0) return best;
    }
    return -1;
  }

  /**
   * The best-scoring walkable node on one ring's perimeter around a world position, or -1.
   *
   * Only the perimeter; the interior was covered by a smaller ring. A row at the ring's own
   * `|oz|` is a whole side and is walked cell by cell, and the rows between it contribute
   * their two end cells only — which is what the stride is: one along a side, the ring's full
   * width across the middle.
   */
  private bestInRing(ring: number, x: number, y: number, z: number, reach: number): number {
    const cx = this.cellX(x);
    const cz = this.cellZ(z);
    let best = -1;
    let bestScore = Infinity;
    for (let oz = -ring; oz <= ring; oz++) {
      const stride = Math.abs(oz) === ring ? 1 : Math.max(1, 2 * ring);
      for (let ox = -ring; ox <= ring; ox += stride) {
        const ix = cx + ox;
        const iz = cz + oz;
        if (!this.inBounds(ix, iz)) continue;
        const node = this.bestLayerIn(this.index(ix, iz), x, y, z, reach);
        if (node < 0) continue;
        const score = this.cellScore(node, x, y, z);
        if (score >= bestScore) continue;
        bestScore = score;
        best = node;
      }
    }
    return best;
  }

  /**
   * The best-scoring walkable surface in one column, or -1.
   *
   * Taking a column's own best before comparing columns is the same answer as comparing every
   * node of every column at once — a minimum is the minimum of its parts — and it keeps the
   * ring walk one loop shallower.
   */
  private bestLayerIn(column: number, x: number, y: number, z: number, reach: number): number {
    let best = -1;
    let bestScore = Infinity;
    for (let l = 0; l < this.layers; l++) {
      const i = l * this.columnCount + column;
      if (this.walkable[i] !== 1 || Math.abs((this.height[i] ?? 0) - y) > reach) continue;
      const score = this.cellScore(i, x, y, z);
      if (score >= bestScore) continue;
      bestScore = score;
      best = i;
    }
    return best;
  }

  /** Squared distance from a world position to a node's surface, with height weighted. */
  private cellScore(node: number, x: number, y: number, z: number): number {
    const dx = this.centerX(this.indexOfX(node)) - x;
    const dz = this.centerZ(this.indexOfZ(node)) - z;
    const dy = (this.height[node] ?? 0) - y;
    return dx * dx + dz * dz + dy * dy * HEIGHT_WEIGHT;
  }
  //#endregion
}
//#endregion
