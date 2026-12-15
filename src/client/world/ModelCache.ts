/**
 * Model files, read once and shared by every world that asks (2026-12-15).
 *
 * `MapModels` used to keep a template for the world that loaded it and free it with that world:
 * "a second world on the same map reads the files again; the browser's HTTP cache makes that a
 * decode and not a download". It is a decode of 38 files, their geometry and their images, and
 * it is paid by the menu's backdrop, by the launch, by the next online map in the arena and by a
 * rematch -- the same files each time, on the main thread each time.
 *
 * This is the cache that makes the second reader free. A template is **owned by the cache** and
 * lent out as a lease: every world holds one lease per file it draws, and a template is freed
 * when the last lease on it is gone, not when the first world that read it is. No template is
 * ever shared by two worlds that dispose at different times, which is the only reason the old
 * comment gave for not sharing at all.
 *
 * ## What it keeps, and for how long
 *
 * A template with no lease is **idle**, not freed, so that a world that is torn down and its
 * successor that is built a moment later -- the menu's map and the launch's, the match and its
 * rematch -- find the work already done. Idle is bounded two ways, and both exist to keep the
 * promise that one map's scenery is on the GPU at a time:
 *
 *  - `evictIdleExcept(urls)`: a world that starts reading a map names the files it wants, and
 *    every idle template that is not one of them is freed at once. A different map therefore
 *    never sits beside the old one's textures, however recently the old one was let go.
 *  - a timer, `IDLE_MS`: for the case with no successor, such as the menu going back to a map
 *    that has no models at all. The scenery of a match that is over does not stay resident
 *    behind a screen that never asks for it.
 *
 * It holds no opinion about what a template is: `load` is handed in, so a test reads from a fake
 * and the game reads from `GLTFLoader`.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { ModelTemplate } from './MapModels';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** One world's hold on one file's template. Releasing it twice is harmless. */
export interface ModelLease {
  readonly template: ModelTemplate;
  release(): void;
}

interface Entry {
  readonly url: string;
  readonly template: Promise<ModelTemplate>;
  /** The template once it has landed; null while it is being read. */
  resolved: ModelTemplate | null;
  leases: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * How long a template nobody holds is kept for a successor that has not arrived yet.
 *
 * A launch reads its map after the build queue has finished chunking it, which is a few seconds
 * on Crownstone, so this is several times that and short next to a player's attention: a
 * match that ends and a menu that settles on another map should not still hold 700 MB a
 * minute later.
 */
export const IDLE_MS = 20_000;
//#endregion

// ====================================== CLASS ModelCache ====================================== \\
//#region Class ModelCache
export class ModelCache {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private readonly entries = new Map<string, Entry>();
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  /** `load` reads one file into a template. It may reject; the cache forgets a file that did. */
  constructor(
    private readonly load: (url: string) => Promise<ModelTemplate>,
    private readonly dispose: (template: ModelTemplate) => void,
  ) {}
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * A lease on `url`'s template, reading the file if nobody has. Two worlds asking for one file
   * while it is being read share the read. Rejects when the file does not load, and then holds
   * nothing: the next ask reads it again.
   */
  acquire(url: string): Promise<ModelLease> {
    let entry = this.entries.get(url);
    if (entry === undefined) {
      const template = this.load(url);
      entry = { url, template, resolved: null, leases: 0, idleTimer: null };
      this.entries.set(url, entry);
      const made = entry;
      template.then(
        (t) => {
          // Before any lease is handed out: those are made in a later `then` on the same promise.
          made.resolved = t;
        },
        () => {
          if (this.entries.get(url) === made) this.entries.delete(url);
        },
      );
    }
    const held = entry;
    this.revive(held);
    held.leases += 1;
    return held.template.then((template) => this.lease(held, template));
  }

  /**
   * Free every idle template whose file is not in `keep`. A world that starts reading a map
   * calls this with that map's files, after it has asked for them, so a template the new map
   * wants is a lease by then and one it does not want is gone.
   */
  evictIdleExcept(keep: ReadonlySet<string>): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.leases === 0 && !keep.has(entry.url)) this.evict(entry);
    }
  }

  /** What the cache holds, for the console and for tests. */
  report(): { files: number; leased: number; idle: number } {
    let leased = 0;
    for (const entry of this.entries.values()) if (entry.leases > 0) leased += 1;
    return { files: this.entries.size, leased, idle: this.entries.size - leased };
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  private lease(entry: Entry, template: ModelTemplate): ModelLease {
    let released = false;
    return {
      template,
      release: (): void => {
        if (released) return;
        released = true;
        entry.leases -= 1;
        if (entry.leases === 0 && entry.resolved !== null) this.makeIdle(entry);
      },
    };
  }

  private makeIdle(entry: Entry): void {
    if (entry.idleTimer !== null) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.leases === 0) this.evict(entry);
    }, IDLE_MS);
  }

  private revive(entry: Entry): void {
    if (entry.idleTimer === null) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  private evict(entry: Entry): void {
    this.revive(entry);
    if (this.entries.get(entry.url) === entry) this.entries.delete(entry.url);
    if (entry.resolved !== null) this.dispose(entry.resolved);
  }
  //#endregion
}
//#endregion
