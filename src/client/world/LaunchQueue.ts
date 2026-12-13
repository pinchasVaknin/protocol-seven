/**
 * The order the bytes of a launch are fetched in (fix plan §2.4).
 *
 * Without this the browser decides. A launch asks for the gallery's pictures and the map's
 * 38 model files at once, they share one connection pool, and the first picture -- the thing
 * the player is looking at -- waits behind model files nobody can see yet. Hints
 * (`fetchpriority`) ask the browser to prefer one over another; they do not say "not yet".
 * The human chose a queue of our own (2026-12-14), so this is that: we say what is fetched,
 * and in what order.
 *
 * ## Two phases, because they are not the same kind of wait
 *
 * The opening pictures go first and **one at a time**, because the first of them is on screen
 * within a second and anything sharing the pipe with it is delaying it. The map's models
 * follow with a few in flight at once: nobody is looking at them, so what matters is total
 * throughput rather than which lands first, and a single lane over 38 files wastes the round
 * trip of each on the latency of the last.
 *
 * ## It only warms, it never owns
 *
 * A fetch here puts the file in the browser's HTTP cache and nothing else. `MapModels` still
 * reads and parses every model exactly as it did, and `MapGallery` still sets its own `src`;
 * both simply find the bytes already here. So nothing in this file can leak a GPU resource,
 * and a failure costs only the warmth -- the real reader reports it in its own words.
 *
 * ## The count is the real one
 *
 * `total` is the number of files asked for and `finished` the number that have come back,
 * landed or failed. That is what the loading meter is driven by, together with the build's
 * chunk count, and it is a count of work rather than a clock: the rule `LoadingScreen` states
 * and `MapGallery` inherits holds here too.
 */

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Model files in flight at once, once the pictures are out of the way. */
const LANES = 4;
//#endregion

// ===================================== CLASS LaunchQueue ====================================== \\
//#region Class LaunchQueue
export class LaunchQueue {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private asked = 0;
  private back = 0;
  /** Bumped by `start` and `cancel`, so a fetch from a launch that is over cannot report. */
  private generation = 0;
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /** Files asked for in this launch. 0 before one starts. */
  get total(): number {
    return this.asked;
  }

  /** Files that have come back, landed or failed. */
  get finished(): number {
    return this.back;
  }

  /** Whether every file asked for has come back. True of a queue that was never started. */
  get complete(): boolean {
    return this.back >= this.asked;
  }

  /**
   * Begin a launch: `first` serially, then `rest` a few at a time.
   *
   * Starting again abandons whatever was in flight, in the sense that matters here -- its
   * answers are ignored and its bytes are the browser's business, not ours.
   */
  start(first: readonly string[], rest: readonly string[]): void {
    const mine = ++this.generation;
    this.asked = first.length + rest.length;
    this.back = 0;
    void this.run(mine, first, rest);
  }

  /** Abandon a launch in flight. The counts go back to a queue that was never started. */
  cancel(): void {
    this.generation += 1;
    this.asked = 0;
    this.back = 0;
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private async run(mine: number, first: readonly string[], rest: readonly string[]): Promise<void> {
    for (const url of first) {
      if (this.generation !== mine) return;
      await this.warm(mine, url);
    }
    let next = 0;
    const lane = async (): Promise<void> => {
      for (;;) {
        if (this.generation !== mine) return;
        const i = next++;
        const url = rest[i];
        if (url === undefined) return;
        await this.warm(mine, url);
      }
    };
    await Promise.all(Array.from({ length: Math.min(LANES, rest.length) }, lane));
  }

  /**
   * One file into the browser's cache.
   *
   * A failure counts as finished. The meter describes work gone through, not work that
   * succeeded, and the reader that actually needs this file is the one that reports it
   * missing -- counting it twice would stall a launch over a file the map can live without.
   */
  private async warm(mine: number, url: string): Promise<void> {
    try {
      await fetch(url, { cache: 'force-cache' });
    } catch {
      // Swallowed by design; see above.
    }
    if (this.generation === mine) this.back += 1;
  }
  //#endregion
}
//#endregion
