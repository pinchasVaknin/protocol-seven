/**
 * What a match is still waiting for, and how far along it is (2026-12-13).
 *
 * Before this, the files a match needs were started and dropped on the floor: `MatchWorld`'s
 * constructor said `void this.mapModels.load(...)` and nothing could ask whether the thirty-
 * eight files had landed. A loading screen cannot be built over a promise nobody holds, and a
 * screen driven by a timer instead is worse than no screen, because it keeps moving when the
 * thing it claims to describe has stopped. So the files are registered here as they are asked
 * for, and the gate is the one thing to ask.
 *
 * ## A file that fails is a file that is done
 *
 * This is the rule that keeps the gate from sticking shut. `MapModels` already makes the
 * bargain -- a model that does not load leaves its collision standing invisible, a worse
 * picture and an identical game -- and the gate makes the same one: a rejected task advances
 * `done` exactly as a kept one does, and is additionally counted in `failed`. A gate that
 * waited for a 404 would be a gate that never opened.
 *
 * ## It does not say what went wrong
 *
 * Only how many did. The task's owner logs the failure, because the owner is what knows the
 * consequence -- `MapModels` can say "its placements stay undrawn" and the gate cannot. Two
 * lines in the console for one missing file would be noise, so the gate keeps count and stays
 * quiet.
 *
 * ## Register before you wait
 *
 * `whenOpen` drains until nothing is pending, so a task registered while it is waiting is
 * waited for too. A task registered *after* it has opened is not: the gate has already
 * answered. Everything a match gates on is registered in one constructor, so this is a note
 * about the shape of the thing rather than a trap anyone is near.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
// None: the gate counts promises and knows nothing about what is in them.
//#endregion

// ========================================== TYPES ============================================= \\
//#region Types
/**
 * Where a loader hands its per-file promises, so it never has to know what is counting them.
 *
 * `MapModels.load` takes one of these rather than a `LoadGate`, which is what lets a test or a
 * probe call it with nothing at all and lets the gate stay a client-side concern.
 */
export interface LoadSink {
  /** One thing to wait for. `name` is for a caller that wants to say what is outstanding. */
  add(name: string, task: Promise<unknown>): void;
}

/** How far along the gate is, as a whole. */
export interface LoadProgress {
  /** Tasks that have settled, kept or failed. */
  readonly done: number;

  /** Tasks registered. */
  readonly total: number;

  /** Of the settled, how many rejected. */
  readonly failed: number;

  /** `done / total`, and 1 when there is nothing to wait for, so a bar is never stuck at 0. */
  readonly ratio: number;
}
//#endregion

// ====================================== CLASS LoadGate ======================================== \\
//#region Class LoadGate
export class LoadGate implements LoadSink {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private total = 0;

  private settled = 0;

  private failures = 0;

  /** One per registered task, each already caught, so `whenOpen` can await them all. */
  private readonly waits: Promise<void>[] = [];

  private readonly listeners = new Set<(progress: LoadProgress) => void>();

  /** The name of every task still pending, in the order registered. */
  private readonly pending = new Set<string>();
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  add(name: string, task: Promise<unknown>): void {
    this.total += 1;
    this.pending.add(name);
    this.waits.push(
      task.then(
        () => undefined,
        () => {
          this.failures += 1;
        },
      ).then(() => {
        this.settled += 1;
        this.pending.delete(name);
        this.announce();
      }),
    );
  }

  /**
   * What the gate is still waiting for, by name.
   *
   * The reason the names are kept at all: a gate that will not open is a bug report with one
   * useful line in it, and that line is which file never came back. Two tasks registered under
   * one name are one entry here, which is why the count comes from `progress` and not from
   * this.
   */
  get outstanding(): readonly string[] {
    return [...this.pending];
  }

  get progress(): LoadProgress {
    return {
      done: this.settled,
      total: this.total,
      failed: this.failures,
      ratio: this.total === 0 ? 1 : this.settled / this.total,
    };
  }

  /** Every task registered by the time it stops pending. See the overview on what it misses. */
  async whenOpen(): Promise<LoadProgress> {
    while (this.settled < this.total) await Promise.all([...this.waits]);
    return this.progress;
  }

  /** Called on every settle. The answer unsubscribes. */
  onChange(listener: (progress: LoadProgress) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private announce(): void {
    const progress = this.progress;
    for (const listener of [...this.listeners]) listener(progress);
  }
  //#endregion
}
//#endregion
