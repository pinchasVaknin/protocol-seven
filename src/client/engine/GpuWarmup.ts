/**
 * Shaders and textures onto the GPU before the frame that needs them (2026-09-28, part 5).
 *
 * ## What it is fixing
 *
 * Nothing in the client compiled a program or uploaded a texture ahead of time, so both happened
 * inside the first `renderer.render` that drew the thing: a model's first frame, and — because a
 * program is compiled *for a light setup* and every map has its own number of point lights — the
 * first frame of every new map, for everything in it. Measured in this tree, entering a match:
 * two frames of 116 ms and 211 ms compiling 10 and 7 programs, and more as the bots' weapons and
 * the sentry arrived. The playtest measured the same stalls at about a second on its machine.
 *
 * The frame is only half of the cost. A blocked main thread runs no simulation ticks and sends no
 * commands, so every stall also tripped the netcode's catch-up — the 62–67-tick resyncs the report
 * found after each one.
 *
 * ## What it does instead
 *
 * Two things, and they cover each other's gaps:
 *
 * 1. **The scene, before the frame that would first draw it.** Anything that changes what the next
 *    frame needs — a new map, a template that has just arrived — calls `requestScene`. The next
 *    frame then does all of its usual work (the bots' avatars are created, the weapons put in their
 *    hands) and, instead of drawing, hands the scene to `compileAsync` and uploads its textures.
 *    The frames after that are skipped — the canvas keeps the last picture — until the GPU says the
 *    programs are linked. Compiling the real objects, already configured, is what makes it exact: a
 *    program's key includes per-object facts like `receiveShadow`, which a template need not share.
 *    The simulation and the network keep running underneath, because nothing is blocked.
 * 2. **Templates, when they arrive** (`adopt`). A sentry model lands at the start of a match and is
 *    not drawn until somebody places one, so no scene contains it; its programs are compiled against
 *    the world's lights as it arrives, and its textures uploaded.
 *
 * A hold never outlasts `MAX_HOLD_MS`: past that the frame is drawn and whatever is left compiles
 * the old way, so a driver that never reports completion cannot freeze the picture.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { logger } from '../../shared/core/Log';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
interface Target {
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
}

/** What `compile` uses of a renderer. */
export type Compiler = Pick<THREE.WebGLRenderer, 'compile' | 'properties' | 'extensions'>;
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const log = logger('GpuWarmup');

/** The longest the picture is held for a compile. */
const MAX_HOLD_MS = 1500;

/** The longest `compile` waits for the GPU to report a program linked before it stops asking. */
export const COMPILE_GIVE_UP_MS = 10_000;

/**
 * Of one held frame, how long may go on putting textures up.
 *
 * Measured entering a match on Crownstone (2026-12-20): the hold's first pass uploaded 22
 * textures in one unbroken 212 ms block -- 9.6 ms each on average and one of them 31 ms -- as
 * part of the 549 ms stretch in which the browser got no frame at all. The launch path had had
 * a budget since 2026-12-14 (`upload`); this one never did.
 *
 * Small on purpose. A texture cannot be uploaded in halves, so the worst frame is this budget
 * plus the largest single texture, and with textures this expensive the number of frames is
 * decided by how many there are, not by the budget: 4 ms or 12 ms both come out at roughly one
 * texture a frame. The small number is the one that keeps the worst frame near the floor.
 */
const HOLD_UPLOAD_BUDGET_MS = 4;

const SHADOW_SIDE: Record<number, THREE.Side> = {
  [THREE.FrontSide]: THREE.BackSide,
  [THREE.BackSide]: THREE.FrontSide,
  [THREE.DoubleSide]: THREE.DoubleSide,
};

let shadowTarget: THREE.WebGLRenderTarget | null = null;
//#endregion

// ====================================== CLASS GpuWarmup ======================================= \\
//#region Class GpuWarmup
class GpuWarmup {
  // ========================================== FIELDS ========================================== \\
  //#region Fields
  private renderer: THREE.WebGLRenderer | null = null;
  private world: Target | null = null;
  /**
   * Every template adopted so far, compiled again for each new scene's lights. A skin warmed for
   * the menu's lights is the wrong program on a map with another number of point lamps — measured:
   * the first frame after the arena's hold compiled a body's two programs the hold had not, for a
   * bot whose skinned avatar replaced its placeholder two frames into the hold.
   */
  private readonly adopted = new Set<THREE.Object3D>();
  private requested = false;
  private inFlight: Promise<void> | null = null;
  private holdStartedMs = 0;
  /** For the console: how many holds there have been, and how long the last one lasted. */
  private holds = 0;
  private lastHoldMs = 0;
  //#endregion

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * The renderer and the scene every template is drawn into. `camera` decides only which lights
   * count (their layers); any camera in the scene will do.
   */
  attach(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    this.renderer = renderer;
    this.world = { scene, camera };
  }

  /** The next frame should prepare its scene before drawing it. */
  requestScene(): void {
    this.requested = true;
  }

  /**
   * A template has arrived: upload its textures and compile its programs for the world's lights,
   * so the first copy drawn costs nothing. Also asks the next frame to compile its scene, which is
   * where the copies already placed by then are covered exactly. Resolves either way.
   */
  adopt(root: THREE.Object3D): Promise<void> {
    this.adopted.add(root);
    this.requestScene();
    const renderer = this.renderer;
    const world = this.world;
    if (renderer === null || world === null) return Promise.resolve();
    uploadTextures(renderer, root);
    return compile(renderer, root, world.camera, world.scene);
  }

  /**
   * Called just before a frame is drawn, with what it is about to draw. True means **do not draw
   * this frame**: the scene is being compiled. Starts that compile on the first frame after a
   * request, and answers true until it finishes or `MAX_HOLD_MS` passes.
   *
   * `extra` is the viewmodel's layer, compiled alongside: it is a scene of its own, with its own
   * lights, drawn over the world in the same frame.
   */
  hold(scene: THREE.Scene, camera: THREE.Camera, extra: Target | null = null): boolean {
    const renderer = this.renderer;
    if (renderer === null) return false;
    if (this.inFlight === null && this.requested) {
      this.requested = false;
      this.holdStartedMs = performance.now();
      const started = this.compileUntilStill(renderer, scene, camera, extra).then(() => {
        this.holds++;
        this.lastHoldMs = performance.now() - this.holdStartedMs;
        if (this.inFlight === started) this.inFlight = null;
      });
      this.inFlight = started;
    }
    if (this.inFlight === null) return false;
    if (performance.now() - this.holdStartedMs > MAX_HOLD_MS) {
      log.warn(`a scene compile outlasted ${MAX_HOLD_MS} ms; drawing anyway.`);
      this.inFlight = null;
      return false;
    }
    return true;
  }

  /**
   * Nothing asked for and nothing compiling, so the next frame is drawn. A launch waits for this
   * before it lifts its pictures off the world. True with no renderer attached: nothing to wait on.
   */
  get settled(): boolean {
    return this.renderer === null || (!this.requested && this.inFlight === null);
  }

  /**
   * Upload part of a list from `texturesOf`, taking what it uploads off it, and stop at
   * `budgetMs`. For a map about to be shown: uploaded all at once, map 1's textures froze the
   * loading pictures for 1.6 seconds (the human, 2026-12-14).
   */
  upload(queue: THREE.Texture[], budgetMs: number): void {
    const renderer = this.renderer;
    if (renderer === null) {
      queue.length = 0;
      return;
    }
    const startedMs = performance.now();
    do {
      const next = queue.pop();
      if (next === undefined) return;
      renderer.initTexture(next);
    } while (performance.now() - startedMs < budgetMs);
  }

  /** For the console: how many holds there have been and how long the last one took. */
  report(): { holds: number; lastHoldMs: number; holding: boolean } {
    return { holds: this.holds, lastHoldMs: Math.round(this.lastHoldMs), holding: this.inFlight !== null };
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /**
   * Compile the scene, and every adopted template for its lights, and go again until a pass adds
   * no program.
   *
   * Again, because the frames go on being prepared while the first pass compiles: the bodies are
   * built two a frame (`BotRenderer`), so a skinned avatar that replaces its placeholder during the
   * hold, and the weapon put in its hand, were not in the scene the first pass saw. A second pass
   * over a scene whose programs are already cached costs a traversal; it stops the moment nothing
   * new turns up, and `MAX_HOLD_MS` stops it regardless.
   */
  /**
   * Every texture under `root`, onto the GPU a few milliseconds a frame rather than all at once.
   *
   * Nothing is drawn while the hold runs, but the main thread is not the renderer's alone: the
   * simulation ticks, the netcode sends, and the loading pictures -- which are the DOM, not the
   * canvas -- keep moving. All three stop dead inside one 212 ms upload, and the netcode's
   * catch-up resync afterwards is the cost this whole file exists to avoid.
   *
   * Past `MAX_HOLD_MS` this gives up and leaves the rest. `hold` has already let the frame be
   * drawn by then, and adding four milliseconds to each drawn frame to finish a warm-up nobody
   * is waiting for would be the opposite of the point: what is left goes up in the frame that
   * first samples it, which is how it worked before any of this existed.
   */
  private async uploadOverFrames(root: THREE.Object3D): Promise<void> {
    const queue = texturesOf(root);
    for (;;) {
      this.upload(queue, HOLD_UPLOAD_BUDGET_MS);
      if (queue.length === 0) return;
      if (performance.now() - this.holdStartedMs > MAX_HOLD_MS) return;
      await nextFrame();
    }
  }

  private async compileUntilStill(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    extra: Target | null,
  ): Promise<void> {
    for (let pass = 0; pass < 6; pass++) {
      const before = renderer.info.programs?.length ?? 0;
      await this.uploadOverFrames(scene);
      const work = [compile(renderer, scene, camera, scene), compileShadowPass(renderer, scene, camera)];
      if (pass === 0) {
        for (const root of this.adopted) work.push(compile(renderer, root, camera, scene));
      }
      if (extra !== null) {
        await this.uploadOverFrames(extra.scene);
        work.push(compile(renderer, extra.scene, extra.camera, extra.scene));
      }
      await Promise.all(work);
      if (pass > 0 && (renderer.info.programs?.length ?? 0) === before) return;
      if (performance.now() - this.holdStartedMs > MAX_HOLD_MS) return;
    }
  }
  //#endregion
}
//#endregion

// ===================================== DERIVED CONSTANTS ====================================== \\
//#region Derived Constants
/**
 * One for the page, like `palette`: templates arrive deep inside services that have no renderer,
 * and threading one down to each of them to hold one reference would be ceremony. `Game` attaches
 * the renderer and the scene once, at boot.
 */
export const gpuWarmup = new GpuWarmup();
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * `WebGLRenderer.compileAsync`, with the wait done here instead of by three.js.
 *
 * Its wait polls every material it compiled, every 10 ms, for `currentProgram.isReady()` — and a
 * material disposed in the meantime has had its properties removed, so `currentProgram` is
 * undefined and the poll throws inside a `setTimeout`, where nobody can catch it, and its promise
 * never settles (r185). Materials are disposed during a wait whenever a scene is torn down
 * mid-compile: a reconnect, a map change, an avatar replacing its placeholder. Here a disposed
 * material is simply not waited for — nothing will draw it. And the wait ends after
 * `COMPILE_GIVE_UP_MS` whatever the GPU says: a lost context never reports a program linked, and
 * whatever is left compiles in the first frame that draws it, as before warm-up existed.
 */
export function compile(renderer: Compiler, root: THREE.Object3D, camera: THREE.Camera, scene: THREE.Scene): Promise<void> {
  let waiting: Set<THREE.Material>;
  try {
    waiting = renderer.compile(root, camera, scene);
  } catch (error) {
    log.warn(`compile failed; the first frame will compile instead. ${String(error)}`);
    return Promise.resolve();
  }
  const startedMs = performance.now();
  return new Promise((resolve) => {
    const check = (): void => {
      if (isEveryProgramLinked(renderer, waiting) || performance.now() - startedMs > COMPILE_GIVE_UP_MS) resolve();
      else setTimeout(check, 10);
    };
    // As three.js does: at once when the GPU can report progress; without the extension every
    // program reports ready, and the answer waits a turn.
    if (renderer.extensions.has('KHR_parallel_shader_compile')) check();
    else setTimeout(check, 10);
  });
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * One poll of `waiting`: every material that is linked, or that was disposed while we waited, is
 * dropped from it. True once there is nothing left to wait for.
 */
function isEveryProgramLinked(renderer: Compiler, waiting: Set<THREE.Material>): boolean {
  for (const material of waiting) {
    const program = (renderer.properties.get(material) as { currentProgram?: { isReady(): boolean } }).currentProgram;
    if (program === undefined || program.isReady()) waiting.delete(material);
  }
  return waiting.size === 0;
}

/**
 * The shadow pass's programs, which `compile` does not reach.
 *
 * `WebGLRenderer.compile` prepares each object's own material. The shadow map draws every caster a
 * second time with an internal `MeshDepthMaterial`, set from the caster's material (its side, its
 * cut-out map) and drawn into the shadow map's render target with no scene — so no fog, no
 * environment, no tone mapping, linear output. Measured on entering a match after the scene had
 * been compiled: one frame of 152 ms building four unnamed programs, which were these.
 *
 * So the pass is imitated: one proxy per distinct kind of caster — plain, instanced or skinned,
 * and the depth material's variant — sharing the caster's geometry (and skeleton) with a depth
 * material set the way `WebGLShadowMap.getDepthMaterial` sets its own, compiled for the scene's
 * lights with a render target bound and the fog and environment taken off for the synchronous
 * moment `compile` reads them. Nothing is drawn, and everything is put back before it returns.
 */
function compileShadowPass(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): Promise<void> {
  if (!renderer.shadowMap.enabled) return Promise.resolve();
  const proxies = collectShadowProxies(scene);
  if (proxies.children.length === 0) return Promise.resolve();

  shadowTarget ??= new THREE.WebGLRenderTarget(1, 1);
  const previousTarget = renderer.getRenderTarget();
  const fog = scene.fog;
  const environment = scene.environment;
  scene.fog = null;
  scene.environment = null;
  renderer.setRenderTarget(shadowTarget);
  try {
    return compile(renderer, proxies, camera, scene);
  } finally {
    renderer.setRenderTarget(previousTarget);
    scene.fog = fog;
    scene.environment = environment;
  }
}

/** Every visible shadow caster in `scene`, as one proxy per distinct kind. Never drawn. */
function collectShadowProxies(scene: THREE.Scene): THREE.Group {
  const proxies = new THREE.Group();
  const seen = new Set<string>();
  scene.traverseVisible((node) => {
    const mesh = node as THREE.Mesh;
    if (mesh.isMesh !== true || !mesh.castShadow || (mesh as THREE.BatchedMesh).isBatchedMesh === true) return;
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      addShadowProxy(proxies, seen, mesh, material);
    }
  });
  return proxies;
}

/**
 * `material`'s depth variant on `mesh`'s geometry, added to `proxies` unless `seen` already holds
 * a caster of the same kind — the key is everything the depth program is compiled for.
 */
function addShadowProxy(
  proxies: THREE.Group,
  seen: Set<string>,
  mesh: THREE.Mesh,
  material: THREE.Material | undefined,
): void {
  if (material === undefined || !material.visible) return;
  const depth = depthMaterialFor(material);
  const skinned = (mesh as THREE.SkinnedMesh).isSkinnedMesh === true;
  const instanced = (mesh as THREE.InstancedMesh).isInstancedMesh === true;
  const key = [
    skinned,
    instanced,
    instanced && (mesh as THREE.InstancedMesh).instanceColor !== null,
    mesh.geometry.morphAttributes.position?.length ?? 0,
    depth.side,
    depth.map !== null,
    depth.alphaMap !== null,
    depth.alphaTest > 0,
    depth.displacementMap !== null,
  ].join();
  if (seen.has(key)) return;
  seen.add(key);
  proxies.add(proxyFor(mesh, depth));
}

/** A depth material as `WebGLShadowMap.getDepthMaterial` would set one up for `material`. */
function depthMaterialFor(material: THREE.Material): THREE.MeshDepthMaterial {
  const source = material as THREE.MeshStandardMaterial;
  const depth = new THREE.MeshDepthMaterial();
  depth.side = material.shadowSide ?? SHADOW_SIDE[material.side] ?? THREE.BackSide;
  depth.alphaMap = source.alphaMap ?? null;
  depth.alphaTest = material.alphaToCoverage ? 0.5 : material.alphaTest;
  depth.map = source.map ?? null;
  depth.displacementMap = source.displacementMap ?? null;
  depth.displacementScale = source.displacementScale ?? 1;
  depth.wireframe = (source as { wireframe?: boolean }).wireframe === true;
  return depth;
}

/** An object of the caster's kind, on its geometry, wearing `depth`. Never added to a scene. */
function proxyFor(mesh: THREE.Mesh, depth: THREE.MeshDepthMaterial): THREE.Mesh {
  if ((mesh as THREE.SkinnedMesh).isSkinnedMesh === true) {
    const skinned = mesh as THREE.SkinnedMesh;
    const proxy = new THREE.SkinnedMesh(skinned.geometry, depth);
    proxy.bind(skinned.skeleton, skinned.bindMatrix);
    return proxy;
  }
  if ((mesh as THREE.InstancedMesh).isInstancedMesh === true) {
    const instanced = mesh as THREE.InstancedMesh;
    const proxy = new THREE.InstancedMesh(instanced.geometry, depth, 1);
    proxy.instanceColor = instanced.instanceColor;
    return proxy;
  }
  return new THREE.Mesh(mesh.geometry, depth);
}

/**
 * Every texture under `root`, onto the GPU now rather than in the frame that first samples it.
 *
 * Still in one call, and only for `adopt`: a template arriving mid-match is a handful of
 * textures, where a scene is hundreds. The hold's own upload goes through `uploadOverFrames`.
 */
function uploadTextures(renderer: THREE.WebGLRenderer, root: THREE.Object3D): void {
  for (const texture of texturesOf(root)) renderer.initTexture(texture);
}

/**
 * The next frame, or the next turn of the event loop where there are no frames.
 *
 * A microtask would not do: the whole point is to let the browser have the thread back, and an
 * awaited promise that resolves in a microtask runs before it ever gets it.
 */
function nextFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

/** Every texture with a picture that a material under `root` holds, once each. */
export function texturesOf(root: THREE.Object3D): THREE.Texture[] {
  const seen = new Set<THREE.Texture>();
  root.traverse((node) => {
    const material = (node as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
    if (material === undefined) return;
    for (const m of Array.isArray(material) ? material : [material]) {
      for (const value of Object.values(m)) {
        if (value instanceof THREE.Texture && !seen.has(value) && value.image !== undefined && value.image !== null) {
          seen.add(value);
        }
      }
    }
  });
  return [...seen];
}
//#endregion
