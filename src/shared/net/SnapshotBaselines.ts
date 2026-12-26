/**
 * The snapshots this client has decoded, by id: what the next delta is read against (2026-12-26).
 *
 * The server writes each snapshot as a delta against the newest one this client has **acked**, and
 * names it in the header. That is a round trip old, so several snapshots are in flight past it. The
 * client used to decode against the newest record it held instead, and the two agree only while
 * every value that changes stays changed: one that moves and moves back is *unchanged* to the
 * server, so the field is absent, and the client kept the value in between. When the ack then
 * stepped over that snapshot nothing ever corrected it. A body hidden from this seat stayed drawn
 * where it had last been seen, and nobody could hit it because it was not there.
 *
 * So the client keeps the same ring the server's encoder does, and reads each delta against the
 * snapshot it was written against.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { BASELINE_HISTORY } from './Protocol';
import { copyEntitySnapshot, makeEntitySnapshot, type EntitySnapshot } from './Snapshot';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
interface Frame {
  id: number;
  readonly entities: Map<number, EntitySnapshot>;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** One more than the server's: the frame being decoded takes a slot before its baseline is read. */
const RING = BASELINE_HISTORY + 1;

/** What a body nobody has described yet decodes on top of. Never written to. */
const BLANK = makeEntitySnapshot();
//#endregion

// ================================== CLASS SnapshotBaselines =================================== \\
//#region Class SnapshotBaselines
export class SnapshotBaselines {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly frames: Frame[] = [];
  private readonly pool: EntitySnapshot[] = [];

  /** The slot `begin` writes next, which is always the oldest one. */
  private head = 0;

  /** The snapshot being decoded, and the one it is a delta against (null when it is whole). */
  private current: Frame | null = null;
  private base: Frame | null = null;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor() {
    for (let i = 0; i < RING; i++) this.frames.push({ id: 0, entities: new Map() });
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Start decoding snapshot `id`, written against `baselineId` (zero for a whole one).
   *
   * False when that baseline is not held, and then nothing in the frame can be read. The link is
   * ordered and the ring is as deep as the server's, so an acked snapshot is always still here.
   */
  begin(id: number, baselineId: number): boolean {
    this.base = baselineId === 0 ? null : this.find(baselineId);
    if (baselineId !== 0 && this.base === null) return false;

    const slot = this.frames[this.head];
    if (slot === undefined) return false;
    this.head = (this.head + 1) % RING;
    this.empty(slot);
    slot.id = id;
    this.current = slot;
    return true;
  }

  /** Fill `out` with what the server took this body to be before the delta: blank if it is new. */
  baselineInto(entityId: number, out: EntitySnapshot): void {
    copyEntitySnapshot(this.base?.entities.get(entityId) ?? BLANK, out);
  }

  /** Keep a decoded body as part of the snapshot `begin` opened. */
  store(e: EntitySnapshot): void {
    if (this.current === null) return;
    const rec = this.pool.pop() ?? makeEntitySnapshot();
    copyEntitySnapshot(e, rec);
    this.current.entities.set(e.entityId, rec);
  }

  /** Whether the snapshot being decoded named this body. Every snapshot names every body there is. */
  names(entityId: number): boolean {
    return this.current?.entities.has(entityId) ?? false;
  }

  /** A new seat: its snapshots count from one again, against nothing. */
  reset(): void {
    for (const f of this.frames) this.empty(f);
    this.head = 0;
    this.current = null;
    this.base = null;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private find(id: number): Frame | null {
    for (const f of this.frames) if (f.id === id) return f;
    return null;
  }

  private empty(f: Frame): void {
    for (const rec of f.entities.values()) this.pool.push(rec);
    f.entities.clear();
    f.id = 0;
  }
  //#endregion
}
//#endregion
