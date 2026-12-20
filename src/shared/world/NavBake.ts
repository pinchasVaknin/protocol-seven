/**
 * Baking the navmesh out of map geometry at load (brief S6.5).
 *
 * Nothing here knows anything about maps. It asks the collision world what is in each
 * vertical column, reduces that to the set of surfaces a capsule can actually stand on,
 * links the ones movement can actually get between, and throws away whatever the spawns
 * cannot reach. A map therefore needs no nav authoring at all — only honest `navBounds`,
 * because the bake walks that volume.
 *
 * The interval analysis is the part worth reading: casting a single ray down from the
 * ceiling finds the *topmost* surface, which is sometimes the top of an overhang the player
 * walks under. Instead every collider in the column becomes a `[bottom, top]` interval,
 * overlaps are merged, and **every** merged surface with standing headroom is a candidate
 * floor — lowest first. That is what gives a catwalk deck and the floor beneath it two
 * separate nodes instead of one wrong one.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { nowMs } from '../core/Clock';
import type { CollisionWorld } from './CollisionWorld';
import { makeRayHit, rayBox, rayBoxExit } from './Geometry';
import {
  DIAGONAL_DEPS,
  NAV_SLOPED,
  NAV_DIRS,
  NAV_FIT_COUNT,
  NAV_FIT_POINTS,
  NAV_MAX_LAYERS,
  NavGrid,
  type NavBakeOptions,
  type NavBakeStats,
} from './NavGrid';
import type { Box, Vec3Lit } from './maps/types';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/**
 * One suspension of a sliced bake, for a caller showing progress.
 *
 * `done` and `total` are counted in whatever that phase walks -- columns for `columns`, cells
 * for `links` and `relink` -- so they are comparable only inside a phase. A caller that wants a
 * bar should treat the phases as the stages they are.
 */
export interface NavBakeSlice {
  readonly phase: 'columns' | 'links' | 'relink';
  readonly done: number;
  readonly total: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * How far above the found surface the clearance capsule is placed.
 *
 * A capsule resting exactly on a sloped surface intersects it: the bottom sphere's centre
 * is `radius` above the contact point vertically, but only `radius * cos(theta)` along the
 * surface normal. On the 46 degree limit that is a 0.11 m overlap, which would mark every
 * ramp cell unwalkable. Lifting past the worst case costs a little headroom strictness and
 * buys correct ramps.
 */
const NAV_LIFT = 0.12;

/**
 * How far under an offset the ground has to be for the offset to count as standable.
 *
 * Clear is not the same as standable: an offset that steps off the edge of the surface is clear
 * because it is in open air, and taking it would hand out a point with nothing under it. A step
 * is 0.55 m and a cell is half a metre of possibly sloped ground, so a quarter of a metre is
 * the slack one real surface takes across one cell without being a different surface.
 */
const NAV_SUPPORT = 0.25;

/**
 * The probe that asks for that ground, thin on purpose.
 *
 * A body-wide probe is answered by a wall standing beside the offset, which in the first cut of
 * this put walkable cells down the outside face of a map's floor slab. Ground under the feet is
 * a question about a line, not about a volume.
 */
const NAV_SUPPORT_RADIUS = 0.05;

/**
 * Columns walked between two suspensions of a sliced bake.
 *
 * Measured on Crownstone (2026-12-20), the largest map: 57,600 columns in 186 ms, so 3.2 us a
 * column and this is about 0.8 ms of work. A budget is checked *after* a slice, so the worst
 * frame a caller can see is its budget plus one slice -- which is why this is small enough to
 * disappear into a 20 ms launch budget rather than sized to fill one.
 */
const NAV_COLUMNS_PER_SLICE = 256;

/**
 * Cells walked between two suspensions of the linking pass. The same arithmetic, cheaper per
 * cell: 0.27 us, because only a walkable cell has any neighbours to look at.
 */
const NAV_LINK_CELLS_PER_SLICE = 2048;

/** Colliders considered in one vertical column. Well past anything a map stacks. */
const MAX_COLUMN = 96;

/** Above this, a walkable surface is a route rather than floor, and is sampled finer. */
const ELEVATED_METRES = 1.0;

const columnCandidates = new Int32Array(512);
const intervalLo = new Float64Array(MAX_COLUMN);
const intervalHi = new Float64Array(MAX_COLUMN);
const intervalNy = new Float64Array(MAX_COLUMN);
const intervalOrder = new Int32Array(MAX_COLUMN);
const columnRay = makeRayHit();

/** Standable surfaces found in the current column, lowest first. Sized to the ceiling. */
const surfaceY = new Float64Array(NAV_MAX_LAYERS);
const surfaceNy = new Float64Array(NAV_MAX_LAYERS);
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * The whole bake, in one call. What the server and every test use.
 *
 * A drain over the sliced form rather than a second implementation: two copies of the column
 * walk would be two places for a map's graph to diverge, and the fingerprints below pin the
 * result of *this* function against two shipped maps bit for bit.
 */
export function bakeNavmesh(world: CollisionWorld, bounds: Box, opts: NavBakeOptions): NavGrid {
  const steps = bakeNavmeshChunked(world, bounds, opts);
  for (;;) {
    const step = steps.next();
    if (step.done === true) return step.value;
  }
}

/**
 * The same bake, handed back a slice at a time.
 *
 * Crownstone's bake is 162 ms (2026-12-20) and it used to land whole on the frame that cuts
 * from the loading pictures into the match. The work splits the way the AO bake did: flat loops,
 * each of which takes a cursor and nothing else. Where the time goes, on Crownstone: the column
 * walk 72 %, the two linking passes 24 %, and the prune and the two counting passes the
 * remaining 3 % -- which is why those three run whole and only the first two are sliced.
 */
export function* bakeNavmeshChunked(
  world: CollisionWorld,
  bounds: Box,
  opts: NavBakeOptions,
): Generator<NavBakeSlice, NavGrid> {
  // The work, not the wall: a sliced bake sits suspended between frames, and `bakeMs` is meant
  // to say what the bake cost, not how long the caller took to ask for all of it.
  let worked = 0;
  let resumedAt = nowMs();
  const layers = Math.max(1, Math.min(NAV_MAX_LAYERS, Math.floor(opts.layers)));
  const cs = opts.cellSize;
  const originX = Math.floor(bounds.min.x / cs) * cs;
  const originZ = Math.floor(bounds.min.z / cs) * cs;
  const dimX = Math.max(1, Math.ceil((bounds.max.x - originX) / cs));
  const dimZ = Math.max(1, Math.ceil((bounds.max.z - originZ) / cs));

  const stats: NavBakeStats = {
    cells: dimX * dimZ * layers,
    walkable: 0,
    pruned: 0,
    links: 0,
    bakeMs: 0,
    stacked: 0,
    climbLinks: 0,
  };
  const grid = new NavGrid(cs, originX, originZ, dimX, dimZ, layers, stats);

  const columns = grid.columnCount;
  const cells = grid.cellCount;
  for (const done of markStandableColumns(world, grid, bounds, opts)) {
    worked += nowMs() - resumedAt;
    yield { phase: 'columns', done, total: columns };
    resumedAt = nowMs();
  }
  for (const done of linkGrid(grid, opts, world)) {
    worked += nowMs() - resumedAt;
    yield { phase: 'links', done, total: cells };
    resumedAt = nowMs();
  }

  stats.pruned = pruneUnreachable(grid, opts.seeds);
  if (stats.pruned > 0) {
    // Links pointed at nodes that no longer exist; rebuild rather than patch.
    stats.walkable -= stats.pruned;
    grid.links.fill(0);
    grid.climb.fill(0);
    grid.linkLayer.fill(0);
    for (const done of linkGrid(grid, opts, world)) {
      worked += nowMs() - resumedAt;
      yield { phase: 'relink', done, total: cells };
      resumedAt = nowMs();
    }
  }

  recordLinkCounts(grid);
  recordStackedColumns(grid);
  stats.bakeMs = worked + (nowMs() - resumedAt);
  return grid;
}

/**
 * A coarse scatter of walkable nodes, for patrol destinations.
 *
 * Sampled on a lattice rather than chosen at random so the points are spread rather than
 * clumped, and taken from the *pruned* grid so every one of them is reachable — a patrol goal
 * A* cannot solve is a bot standing still.
 *
 * **Elevated nodes are sampled at half the stride.** A ground floor is an *area* and a coarse
 * lattice describes it well; a catwalk is a *route* three metres wide, and the same lattice
 * walks straight past most of it. Measured on Foundry: the even lattice put 6 of 77 patrol
 * points on the deck, patrolling is about 5% of what a bot does in a firefight, and across
 * eighteen simulated minutes no bot went up at all. Density has to follow the route, not the
 * floor plan.
 *
 * M4 keyed that off the layer index, and M8's Depot showed why that was the wrong key: a
 * container roof sits in a column whose ground is *solid container*, so the roof is the
 * lowest standable surface there and lands on **layer 0**. Ninety-two roof cells were being
 * sampled at the coarse ground stride and almost all of them missed. Height is the property
 * that actually matters, so height is what is asked.
 */
export function samplePatrolCells(grid: NavGrid, spacingMetres: number): Int32Array {
  const baseStride = Math.max(1, Math.round(spacingMetres / grid.cellSize));
  const fineStride = Math.max(1, Math.round(baseStride / 2));
  const found: number[] = [];
  const taken = new Set<number>();

  sampleGroundLattice(grid, baseStride, found, taken);
  // Second, finer pass over anything off the ground, whichever layer it landed on.
  sampleElevatedLattice(grid, fineStride, found, taken);
  return Int32Array.from(found);
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * Every column's standable surfaces, and whether a body actually fits on each of them.
 *
 * One loop over the columns rather than one over `iz` inside one over `ix`, because a column
 * index *is* `iz * dimX + ix`: the same cells, visited in the same order, one level of
 * nesting shallower.
 */
function* markStandableColumns(
  world: CollisionWorld,
  grid: NavGrid,
  bounds: Box,
  opts: NavBakeOptions,
): Generator<number, void> {
  const stats = grid.stats;
  const topY = bounds.max.y + 1;
  const columnDepth = bounds.max.y - bounds.min.y + 2;

  let column = 0;
  while (column < grid.columnCount) {
    const end = Math.min(grid.columnCount, column + NAV_COLUMNS_PER_SLICE);
    for (; column < end; column++) {
      const ix = column % grid.dimX;
      const iz = (column - ix) / grid.dimX;
      const x = grid.centerX(ix);
      const z = grid.centerZ(iz);
      const intervals = collectColumn(world, x, z, topY, columnDepth);
      const found = standableSurfaces(intervals, bounds.min.y, opts, grid.layers);

      let layer = 0;
      for (let k = 0; k < found && layer < grid.layers; k++) {
        const y = surfaceY[k] ?? 0;
        // The authority on whether a bot fits here is the collision world itself, asked about
        // the cell rather than about its centre alone -- see NAV_FIT_POINTS for why.
        const at = fitPointIn(world, x, y, z, grid.cellSize, opts);
        if (at < 0) continue;
        const node = layer * grid.columnCount + column;
        grid.fitAt[node] = at;
        grid.walkable[node] = 1;
        grid.height[node] = y;
        grid.normalY[node] = surfaceNy[k] ?? 1;
        layer++;
        stats.walkable++;
      }
    }
    yield column;
  }
}

/**
 * Is a body standing here obstructed? Not by anything it would simply step onto.
 *
 * A standing capsule on one tread of a flight of stairs always meets the next tread: the body
 * is 0.70 m across and a tread is 0.3 m deep, so the riser in front is inside the capsule. The
 * movement system does not collide with that -- `stepHeight` is 0.55 m and it steps up -- but a
 * single capsule test does, which is why every stepped staircase on map 1 baked as no walkable
 * cell at all while its ramped staircases baked fine. The watchtower flights are 17 and 18
 * separate boxes rising 0.37 and 0.44 m a step, and the player walks both.
 *
 * So the body is asked about from `stepHeight` up. Below that it is standing on whatever is
 * there, which is the same answer the movement system gives on the first tick, and it cannot
 * be standing *inside* something: anything solid in this column was merged into one interval
 * before the surface was chosen, so the surface is the crate's top and not the floor under
 * it. What the relaxation reaches is geometry in the neighbouring columns the body's width
 * spans -- which is the riser in front of it, and that is the case this is for. The vertical
 * clearance is not relaxed with it: `standableSurfaces` still wants the whole standing height
 * free above the surface before the surface is a surface at all.
 */
function blocked(
  world: CollisionWorld,
  x: number,
  y: number,
  z: number,
  opts: NavBakeOptions,
): boolean {
  const over = opts.asBody ? opts.stepHeight : 0;
  return world.overlapCapsule(x, y + over + NAV_LIFT, z, opts.capsuleRadius, opts.standHeight - over);
}

/**
 * Which of `NAV_FIT_POINTS` a body fits at on this surface, or -1 if none of them.
 *
 * The centre is tried first, so a cell that was walkable before is walkable now, at the same
 * cost and with the same point; only a cell the centre rejects pays for the other four.
 */
function fitPointIn(
  world: CollisionWorld,
  x: number,
  y: number,
  z: number,
  cellSize: number,
  opts: NavBakeOptions,
): number {
  const places = opts.asBody ? NAV_FIT_COUNT : 1;
  for (let at = 0; at < places; at++) {
    const px = x + (NAV_FIT_POINTS[at * 2] ?? 0) * cellSize;
    const pz = z + (NAV_FIT_POINTS[at * 2 + 1] ?? 0) * cellSize;
    if (!blocked(world, px, y, pz, opts)) {
      if (at === 0) return 0;
      if (world.overlapCapsule(px, y - NAV_SUPPORT, pz, NAV_SUPPORT_RADIUS, NAV_SUPPORT)) return at;
    }
  }
  return -1;
}

/**
 * Reduce every collider in the column at (x, z) to a `[bottom, top]` interval, then merge
 * overlaps in place. Returns the number of merged intervals, ordered upward, with
 * `intervalNy[k]` holding the surface normal Y of whichever collider owns the top.
 */
function collectColumn(
  world: CollisionWorld,
  x: number,
  z: number,
  topY: number,
  depth: number,
): number {
  const hash = world.hash;
  hash.beginQuery();
  const n = hash.queryAabb(x, topY - depth, z, x, topY, z, columnCandidates);

  let count = 0;
  for (let k = 0; k < n && count < MAX_COLUMN; k++) {
    const idx = columnCandidates[k] ?? -1;
    if (idx < 0) continue;
    // Straight down: entry is the collider's top surface at this XZ, exit its underside.
    if (!rayBox(world.colliders, idx, x, topY, z, 0, -1, 0, depth, columnRay)) continue;
    const exitT = rayBoxExit(world.colliders, idx, x, topY, z, 0, -1, 0);
    if (exitT <= columnRay.t) continue;
    intervalLo[count] = topY - exitT;
    intervalHi[count] = topY - columnRay.t;
    intervalNy[count] = columnRay.ny;
    count++;
  }
  if (count === 0) return 0;

  sortIntervalsByBottom(count);
  return mergeIntervals(count);
}

/**
 * Order the first `count` intervals by their bottom, into `intervalOrder`.
 *
 * Insertion sort: `count` is a handful of boxes in practice.
 */
function sortIntervalsByBottom(count: number): void {
  for (let i = 0; i < count; i++) intervalOrder[i] = i;
  for (let i = 1; i < count; i++) {
    const cur = intervalOrder[i] ?? 0;
    const key = intervalLo[cur] ?? 0;
    let j = i - 1;
    while (j >= 0 && (intervalLo[intervalOrder[j] ?? 0] ?? 0) > key) {
      intervalOrder[j + 1] = intervalOrder[j] ?? 0;
      j--;
    }
    intervalOrder[j + 1] = cur;
  }
}

/**
 * Merge the ordered intervals forward into the front of the scratch arrays, and return how
 * many are left. Two that touch within 0.1 mm are one surface, and the merged interval takes
 * the normal of whichever collider owns its top.
 */
function mergeIntervals(count: number): number {
  const first = intervalOrder[0] ?? 0;
  let out = 0;
  let curLo = intervalLo[first] ?? 0;
  let curHi = intervalHi[first] ?? 0;
  let curNy = intervalNy[first] ?? 1;
  for (let i = 1; i < count; i++) {
    const src = intervalOrder[i] ?? 0;
    const lo = intervalLo[src] ?? 0;
    const hi = intervalHi[src] ?? 0;
    const ny = intervalNy[src] ?? 1;
    if (lo <= curHi + 1e-4) {
      if (hi > curHi) {
        curHi = hi;
        curNy = ny;
      }
      continue;
    }
    intervalLo[out] = curLo;
    intervalHi[out] = curHi;
    intervalNy[out] = curNy;
    out++;
    curLo = lo;
    curHi = hi;
    curNy = ny;
  }
  intervalLo[out] = curLo;
  intervalHi[out] = curHi;
  intervalNy[out] = curNy;
  return out + 1;
}

/**
 * Every merged surface that is a walkable slope with standing headroom above it, lowest
 * first, written into `surfaceY` / `surfaceNy`. Returns how many were found, capped at
 * the column`s layer count.
 *
 * Taking the lowest first is what makes an overhang something a bot walks *under*; taking
 * the ones above it too is what makes a catwalk somewhere a bot can walk *on*.
 */
function standableSurfaces(
  count: number,
  floorY: number,
  opts: NavBakeOptions,
  layers: number,
): number {
  const needed = opts.standHeight + NAV_LIFT;
  let found = 0;
  for (let i = 0; i < count && found < layers; i++) {
    const top = intervalHi[i] ?? 0;
    if (top < floorY) continue;
    if ((intervalNy[i] ?? 0) < opts.minGroundY) continue;
    const ceiling = i + 1 < count ? (intervalLo[i + 1] ?? Infinity) : Infinity;
    if (ceiling - top < needed) continue;
    surfaceY[found] = top;
    surfaceNy[found] = intervalNy[i] ?? 1;
    found++;
  }
  return found;
}

/**
 * Connectivity.
 *
 * Walks first, then mantles, then diagonals — and the order is the design. A climb link is
 * only ever offered where an ordinary walk was **not** available, so the graph never
 * carries two edges to the same place and A* is never asked to choose between a step and a
 * mantle over the same 0.3 m.
 *
 * Diagonals are deliberately walk-only. A mantle is a forward lunge that ends on the far
 * side of a ledge face, and a diagonal approach meets that face at 45 degrees where
 * `Mantle.detectMantle`'s forward probe is far more likely to miss. Offering a diagonal
 * climb would be offering an edge the bot cannot reliably cross, which is worse than not
 * offering it: a path that exists and cannot be walked is how a bot gets stuck for a whole
 * match. Every climb is a straight-on approach.
 *
 * One loop over the nodes rather than three over layer, `iz` and `ix`, because a node index
 * *is* `layer * columnCount + iz * dimX + ix`: the same nodes in the same order.
 */
function* linkGrid(
  grid: NavGrid,
  opts: NavBakeOptions,
  world: CollisionWorld,
): Generator<number, void> {
  const n = grid.cellCount;
  let node = 0;
  while (node < n) {
    const end = Math.min(n, node + NAV_LINK_CELLS_PER_SLICE);
    for (; node < end; node++) {
      if (grid.walkable[node] !== 1) continue;
      const h = grid.height[node] ?? 0;
      linkStraightNeighbours(grid, opts, world, node, h);
      linkDiagonalNeighbours(grid, opts, world, node, h);
    }
    yield node;
  }
}

/**
 * The four straight neighbours of one node: a walk where movement can cross the height
 * difference, else a mantle, else a step off the edge. Writes this node's `links` and `climb`.
 */
function linkStraightNeighbours(
  grid: NavGrid,
  opts: NavBakeOptions,
  world: CollisionWorld,
  node: number,
  h: number,
): void {
  const ix = grid.indexOfX(node);
  const iz = grid.indexOfZ(node);
  let mask = 0;
  let climbMask = 0;

  for (let d = 0; d < 4; d++) {
    const dir = NAV_DIRS[d];
    if (dir === undefined) continue;
    const j = grid.layerFrom(ix + dir.dx, iz + dir.dz, h, opts.stepHeight, opts.maxDrop,
      slopeRiseFor(grid, opts, node, dir));
    if (j >= 0) {
      mask |= 1 << d;
      grid.setLinkLayer(node, d, grid.layerOf(j));
      continue;
    }
    const climb = grid.climbFrom(ix + dir.dx, iz + dir.dz, h, opts.stepHeight, opts.mantleHeight);
    if (climb >= 0) {
      mask |= 1 << d;
      climbMask |= 1 << d;
      grid.setLinkLayer(node, d, grid.layerOf(climb));
      continue;
    }
    // Stepping off. Not a climb: nothing is pressed, the bot simply walks over the
    // edge — so it is an ordinary link that happens to descend a long way.
    const drop = grid.dropFrom(ix + dir.dx, iz + dir.dz, h, opts.maxDrop, opts.dropHeight);
    if (drop < 0 || !edgeClear(grid, world, opts, node, drop, h)) continue;
    mask |= 1 << d;
    grid.setLinkLayer(node, d, grid.layerOf(drop));
  }

  grid.links[node] = mask;
  grid.climb[node] = climbMask;
}

/**
 * The four diagonals of one node, on top of whatever the straight pass recorded. Walk-only,
 * and only where both orthogonals exist and neither of them was a mantle.
 */
function linkDiagonalNeighbours(
  grid: NavGrid,
  opts: NavBakeOptions,
  world: CollisionWorld,
  node: number,
  h: number,
): void {
  const ix = grid.indexOfX(node);
  const iz = grid.indexOfZ(node);
  const climbMask = grid.climb[node] ?? 0;
  let mask = grid.links[node] ?? 0;

  for (let d = 4; d < 8; d++) {
    const dir = NAV_DIRS[d];
    const deps = DIAGONAL_DEPS[d - 4];
    if (dir === undefined || deps === undefined) continue;
    // No corner cutting. Where both orthogonals exist and neither was a mantle, the ground
    // either side is walkable and the corner is clear by construction -- the cheap answer, and
    // the only one this had until 2026-12-13. Where they do not, it is worth asking the world
    // why: two orthogonals can be missing because a wall stands in them, which is the squeeze
    // this rule is for, or because there is no floor in them at all, which is what a ramp a
    // metre wide running diagonally across the lattice looks like. Its cells touch only at
    // their corners, so the orthogonal rule alone refuses every link on it, and that is how a
    // rotated cottage on map 1 kept a 196-cell upper floor entirely to itself.
    const byOrthogonals =
      (mask & (1 << deps[0])) !== 0 &&
      (mask & (1 << deps[1])) !== 0 &&
      (climbMask & (1 << deps[0])) === 0 &&
      (climbMask & (1 << deps[1])) === 0;
    const j = grid.layerFrom(ix + dir.dx, iz + dir.dz, h, opts.stepHeight, opts.maxDrop,
      slopeRiseFor(grid, opts, node, dir));
    if (j < 0) continue;
    if (!byOrthogonals) {
      if (!opts.asBody) continue;
      if (!cornerClear(grid, world, opts, node, dir, h, grid.height[j] ?? h)) continue;
    }
    mask |= 1 << d;
    grid.setLinkLayer(node, d, grid.layerOf(j));
  }

  grid.links[node] = mask;
}

/**
 * The rise the slope limit allows between this node and a neighbour `dir` away, or 0.
 *
 * Zero unless the node being left is itself sloped: the allowance is for walking a ramp, not
 * for stepping onto one. `cost` is the neighbour's distance in cells, 1 or the root of two.
 */
function slopeRiseFor(
  grid: NavGrid,
  opts: NavBakeOptions,
  node: number,
  dir: Readonly<{ dx: number; dz: number; cost: number }>,
): number {
  if (!opts.asBody || (grid.normalY[node] ?? 1) >= NAV_SLOPED) return 0;
  const g = opts.minGroundY;
  if (g <= 0 || g >= 1) return 0;
  // tan of the slope limit, from its cosine.
  return dir.cost * grid.cellSize * (Math.sqrt(1 - g * g) / g);
}

/**
 * Does a body fit at the corner two diagonal cells share?
 *
 * The lower of the two heights is used, which is the strict reading: a capsule that starts
 * lower meets more, so a corner that passes here passes from both ends.
 */
function cornerClear(
  grid: NavGrid,
  world: CollisionWorld,
  opts: NavBakeOptions,
  node: number,
  dir: Readonly<{ dx: number; dz: number }>,
  fromH: number,
  toH: number,
): boolean {
  const half = grid.cellSize / 2;
  const x = grid.pointX(node) + dir.dx * half;
  const z = grid.pointZ(node) + dir.dz * half;
  return !blocked(world, x, Math.min(fromH, toH), z, opts);
}

/**
 * Can a body get out over the edge between `node` and the lower `drop`, at the height it leaves?
 *
 * A step off is walked level and then fallen, so whatever stands in the level part refuses it.
 * The two cells each fitting a body says nothing about what is between them: beside a stair on
 * map 1 there is a banister, the cell over it is a drop onto the floor below, and a bot sent
 * that way pressed against the rail until the round ended.
 */
function edgeClear(
  grid: NavGrid,
  world: CollisionWorld,
  opts: NavBakeOptions,
  node: number,
  drop: number,
  h: number,
): boolean {
  const x = grid.pointX(drop);
  const z = grid.pointZ(drop);
  if (blocked(world, x, h, z, opts)) return false;
  return !blocked(world, (grid.pointX(node) + x) / 2, h, (grid.pointZ(node) + z) / 2, opts);
}

/** BFS from the spawn seeds; anything unvisited stops being walkable. */
function pruneUnreachable(grid: NavGrid, seeds: readonly Vec3Lit[]): number {
  const seen = new Uint8Array(grid.cellCount);
  floodFromSeeds(grid, seeds, seen);
  return clearUnvisited(grid, seen);
}

/**
 * Mark every node reachable from a spawn seed, breadth first.
 *
 * A seed is a spawn position rather than a node, so it is snapped with a generous ring budget:
 * a spawn that failed to find the graph would prune the whole map it was meant to anchor.
 */
function floodFromSeeds(grid: NavGrid, seeds: readonly Vec3Lit[], seen: Uint8Array): void {
  const queue = new Int32Array(grid.cellCount);
  let head = 0;
  let tail = 0;

  for (const seed of seeds) {
    const start = grid.nearestCell(seed.x, seed.y, seed.z, 20);
    if (start < 0 || seen[start] === 1) continue;
    seen[start] = 1;
    queue[tail++] = start;
  }

  while (head < tail) {
    const i = queue[head++] ?? 0;
    for (let d = 0; d < 8; d++) {
      const j = grid.neighbour(i, d);
      if (j < 0 || seen[j] === 1) continue;
      seen[j] = 1;
      queue[tail++] = j;
    }
  }
}

/** Everything the flood did not reach stops being walkable. Returns how many that was. */
function clearUnvisited(grid: NavGrid, seen: Uint8Array): number {
  const n = grid.cellCount;
  let pruned = 0;
  for (let i = 0; i < n; i++) {
    if (grid.walkable[i] !== 1 || seen[i] === 1) continue;
    grid.walkable[i] = 0;
    grid.links[i] = 0;
    grid.climb[i] = 0;
    grid.linkLayer[i] = 0;
    pruned++;
  }
  return pruned;
}

/** Count what the linking left behind: the edges, and how many of them are mantles. */
function recordLinkCounts(grid: NavGrid): void {
  const n = grid.cellCount;
  let links = 0;
  let climbs = 0;
  for (let i = 0; i < n; i++) {
    links += popcount8(grid.links[i] ?? 0);
    climbs += popcount8(grid.climb[i] ?? 0);
  }
  grid.stats.links = links;
  grid.stats.climbLinks = climbs;
}

/**
 * Count the columns that still carry more than one surface, now that the prune has run.
 *
 * Counted here rather than in the pass that marks them, which is where it used to be and is the
 * obvious place for it (BACKLOG #8, fixed 2026-11-22). Phase 1 finds 1,810 stacked columns on
 * Depot and the reachability prune then throws away the upper surface of 1,380 of them, so the
 * figure the AI panel printed was four times the truth while `walkable` and `links` beside it
 * were both corrected after the prune. 430 is the number of places on that map where a bot can
 * be above another bot, which is what a reader of that line wants to know.
 *
 * There is nothing to decrement during the prune: a column stops being stacked when its
 * *second* surface goes, and the prune walks nodes without knowing how many its column has
 * left. So the columns are walked once at the end — one pass over a grid the bake has already
 * walked several times, after the measurement that matters is finished.
 */
function recordStackedColumns(grid: NavGrid): void {
  let stacked = 0;
  for (let column = 0; column < grid.columnCount; column++) {
    let surfaces = 0;
    for (let layer = 0; layer < grid.layers; layer++) {
      if (grid.walkable[layer * grid.columnCount + column] === 1) surfaces++;
    }
    if (surfaces > 1) stacked++;
  }
  grid.stats.stacked = stacked;
}

function popcount8(v: number): number {
  let x = v & 0xff;
  x = x - ((x >> 1) & 0x55);
  x = (x & 0x33) + ((x >> 2) & 0x33);
  return (x + (x >> 4)) & 0x0f;
}

/** The coarse pass: every layer on the base lattice, with the ground layer allowed a nudge. */
function sampleGroundLattice(
  grid: NavGrid,
  stride: number,
  found: number[],
  taken: Set<number>,
): void {
  const offset = Math.floor(stride / 2);
  for (let layer = 0; layer < grid.layers; layer++) {
    for (let iz = offset; iz < grid.dimZ; iz += stride) {
      for (let ix = offset; ix < grid.dimX; ix += stride) {
        takeGroundNode(grid, grid.node(ix, iz, layer), found, taken);
      }
    }
  }
}

/**
 * One lattice point on the coarse pass.
 *
 * Only the ground layer gets a nudge: an upper layer has genuine holes in it, and
 * snapping to the nearest walkable node would drag the point down onto the floor.
 */
function takeGroundNode(grid: NavGrid, node: number, found: number[], taken: Set<number>): void {
  if (grid.walkable[node] === 1) {
    addPatrolNode(node, found, taken);
    return;
  }
  if (grid.layerOf(node) !== 0) return;
  const x = grid.centerX(grid.indexOfX(node));
  const z = grid.centerZ(grid.indexOfZ(node));
  const near = grid.nearestCell(x, 0, z, 3);
  if (near >= 0) addPatrolNode(near, found, taken);
}

/** The fine pass: the same lattice at half the stride, taking only what is off the ground. */
function sampleElevatedLattice(
  grid: NavGrid,
  stride: number,
  found: number[],
  taken: Set<number>,
): void {
  const offset = Math.floor(stride / 2);
  for (let layer = 0; layer < grid.layers; layer++) {
    for (let iz = offset; iz < grid.dimZ; iz += stride) {
      for (let ix = offset; ix < grid.dimX; ix += stride) {
        takeElevatedNode(grid, grid.node(ix, iz, layer), found, taken);
      }
    }
  }
}

/** One lattice point on the fine pass: a route rather than floor, or nothing. */
function takeElevatedNode(grid: NavGrid, node: number, found: number[], taken: Set<number>): void {
  if (grid.walkable[node] !== 1) return;
  if ((grid.height[node] ?? 0) < ELEVATED_METRES) return;
  addPatrolNode(node, found, taken);
}

/** Keep a node once. The scatter is a set of places, not a count of visits. */
function addPatrolNode(node: number, found: number[], taken: Set<number>): void {
  if (taken.has(node)) return;
  taken.add(node);
  found.push(node);
}
//#endregion
