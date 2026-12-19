/**
 * Which shadow casters belong to the frozen world, and which move.
 *
 * ## Why this exists
 *
 * One `DirectionalLight` casts every shadow in a match. Its position is written once from the
 * map definition and nothing moves it afterwards, so the shadow the world casts is the same
 * picture on frame 1 and on frame 100,000 — and three.js redraws all of it, sixty times a
 * second. Measured on Crownstone at 1600x900: 388 casters, 595 draw calls and 1.92 M triangles
 * a frame with shadows on; 256 and 1.09 M with only the seventeen skinned bodies casting. That
 * difference is about 4 ms, against a 16.7 ms budget the frame was already missing.
 *
 * The fix is to render the static half once and keep it. three.js cannot draw *part* of a
 * shadow map — `WebGLShadowMap.render` clears before it draws — so the choice is all of it
 * every frame or none of it, and "none of it, plus a contact shadow for the things that move"
 * is the only version of that which is not a rewrite of the shadow pass.
 *
 * ## What this file is, and what it is not
 *
 * It is the register of *which half is which*, and nothing else. It changes no flag, touches
 * no light and draws nothing: a system that puts a group in the scene says here whether that
 * group is part of the world or part of what happens in it, and the bake (a later part) reads
 * the answer. Keeping the question separate from the answer is deliberate — the classification
 * is the part that has to be complete and auditable, and `audit` is how we find out that it is
 * before anything starts depending on it.
 *
 * ## Roles
 *
 * - **static** — exists before the bake and never moves: the map, its props, the objectives.
 * - **dynamic** — moves, or appears after the bake: bodies, streaks, thrown equipment.
 * - **unclassified** — a caster under no registered root. This is a defect, not a third mode:
 *   once the world's shadow map is frozen, a caster nobody classified has no shadow at all and
 *   no contact shadow either. `audit` names them so the list can be driven to zero.
 *
 * Registration is by *root*, not by mesh. A system owns one group, adds it to the scene and
 * registers it once; every caster it ever builds under that group inherits the role, including
 * the ones that do not exist yet. A per-mesh register would have to be called from every
 * builder in the tree and would be wrong the first time somebody forgot.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import type * as THREE from 'three';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** What a group's casters are to the world's shadow map. See the file comment. */
export type ShadowRole = 'static' | 'dynamic';

/** One unclassified caster, as `audit` reports it. */
export interface UnclassifiedCaster {
  /** The mesh's own name, or `(unnamed)`. */
  readonly name: string;
  /** Names from the scene root down to the mesh, so the owning system is identifiable. */
  readonly path: string;
}

/** What `audit` found. Counts are of shadow-casting meshes, not of objects. */
export interface ShadowAudit {
  readonly static: number;
  readonly dynamic: number;
  readonly unclassified: number;
  /** Capped at `AUDIT_SAMPLE_CAP`; `unclassified` is the true count. */
  readonly samples: readonly UnclassifiedCaster[];
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * How many unclassified casters `audit` names before it stops collecting.
 *
 * The count is always exact; the list is for reading in a console. A map that classifies
 * nothing would otherwise return four hundred strings, which is not a report, it is the scene.
 */
const AUDIT_SAMPLE_CAP = 20;
//#endregion

// ===================================== CLASS ShadowStage ====================================== \\
//#region Class ShadowStage
export class ShadowStage {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  /** Roots, by the object that was registered. Never the meshes under them. */
  private readonly roots = new Map<THREE.Object3D, ShadowRole>();
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Declare every shadow caster under `root`, now and later, to be `role`.
   *
   * Registering the same root twice replaces the role rather than refusing: a system that
   * rebuilds its group between matches re-registers it, and that is the ordinary path.
   */
  register(root: THREE.Object3D, role: ShadowRole): void {
    this.roots.set(root, role);
  }

  /** Drop a root. Called when the system that owns it takes its group out of the scene. */
  forget(root: THREE.Object3D): void {
    this.roots.delete(root);
  }

  /**
   * `object`'s role, or null when no ancestor of it is registered.
   *
   * The nearest registered ancestor wins, so a dynamic group parented under a static one — a
   * streak dropped into the map's root, say — is still dynamic.
   */
  roleOf(object: THREE.Object3D): ShadowRole | null {
    let node: THREE.Object3D | null = object;
    while (node !== null) {
      const role = this.roots.get(node);
      if (role !== undefined) return role;
      node = node.parent;
    }
    return null;
  }

  /**
   * Count the shadow casters in `scene` by role, and name the ones nobody claimed.
   *
   * Debug-rate, not per-frame: it walks the whole scene and climbs to the root for each caster
   * it finds. `__p7.shadowAudit()` is the caller, and the bake will refuse to run while
   * `unclassified` is not zero.
   */
  audit(scene: THREE.Object3D): ShadowAudit {
    let staticCount = 0;
    let dynamicCount = 0;
    let unclassified = 0;
    const samples: UnclassifiedCaster[] = [];

    scene.traverse((object) => {
      if (!isShadowCaster(object)) return;
      const role = this.roleOf(object);
      if (role === 'static') staticCount++;
      else if (role === 'dynamic') dynamicCount++;
      else {
        unclassified++;
        if (samples.length < AUDIT_SAMPLE_CAP) {
          samples.push({ name: nameOf(object), path: pathOf(object) });
        }
      }
    });

    return { static: staticCount, dynamic: dynamicCount, unclassified, samples };
  }

  /** Forget every root. For a teardown that replaces the whole scene. */
  clear(): void {
    this.roots.clear();
  }

  /** How many roots are registered. For tests and for the console. */
  get size(): number {
    return this.roots.size;
  }
  //#endregion
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * The register for the running page.
 *
 * Process-wide like `gpuWarmup`, and for the same reason: the systems that register are built
 * in half a dozen places that have no dependency on each other and no common owner short of
 * `Game`, and threading one object through all of them buys nothing a module does not already
 * give. It is cleared when a match tears its scene down.
 */
export const shadowStage = new ShadowStage();
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
function isShadowCaster(object: THREE.Object3D): boolean {
  return (object as THREE.Mesh).isMesh === true && object.castShadow;
}

function nameOf(object: THREE.Object3D): string {
  return object.name === '' ? '(unnamed)' : object.name;
}

/** Root-first names, so a reader can tell which group a stray caster hangs from. */
function pathOf(object: THREE.Object3D): string {
  const parts: string[] = [];
  let node: THREE.Object3D | null = object;
  while (node !== null) {
    parts.push(nameOf(node));
    node = node.parent;
  }
  return parts.reverse().join(' / ');
}
//#endregion
