/**
 * A built map's scenery, read into it and put on the GPU before anybody sees it.
 *
 * The geometry of a map is built a chunk at a time; its model files and their textures are the
 * other half, and a map shown without them looks broken. This is that half, for the two places
 * that prepare a map while something else is on screen: behind the menu, and in the warmup
 * arena before an online match.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { gpuWarmup, texturesOf } from '../engine/GpuWarmup';
import { MapModels } from './MapModels';
import type { LoadedMap } from './MapRender';
//#endregion

// ===================================== CLASS MapDressing ====================================== \\
//#region Class MapDressing
export class MapDressing {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  readonly map: LoadedMap;
  /** The scenery placed into `map.root`. Whoever takes the map takes this and disposes both. */
  readonly models = new MapModels();
  /** Textures still to upload; null until the files are in. */
  private uploads: THREE.Texture[] | null = null;
  private disposed = false;
  //#endregion

  // ======================================= CONSTRUCTOR ======================================== \\
  //#region Constructor
  constructor(map: LoadedMap) {
    this.map = map;
    if ((map.def.models?.length ?? 0) === 0) {
      this.uploads = [];
      return;
    }
    void this.models.load(map.root, map.def).then(() => {
      if (!this.disposed) this.uploads = texturesOf(map.root);
    });
  }
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * The files are in and placed in the map: its geometry, materials and textures all exist, and
   * what is left is putting the textures on the GPU. This is what a server waiting on a client
   * is owed -- a map that can be shown -- and not `done`, which is the GPU's business.
   */
  get placed(): boolean {
    return this.uploads !== null;
  }

  /** The files are in and their textures are up. */
  get done(): boolean {
    return this.uploads !== null && this.uploads.length === 0;
  }

  /** Upload a few textures, stopping at `budgetMs`, so a frame on screen does not freeze. */
  pump(budgetMs: number): void {
    if (this.uploads !== null) gpuWarmup.upload(this.uploads, budgetMs);
  }

  /** Throw the scenery away, for a map nobody took. */
  dispose(): void {
    this.disposed = true;
    this.models.dispose();
  }
  //#endregion
}
//#endregion
