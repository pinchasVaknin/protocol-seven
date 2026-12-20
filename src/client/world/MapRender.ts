/**
 * The render half of the map loader (M9 split — see `shared/world/MapLoader.ts`).
 *
 * Merged brush geometry, instanced props, materials, lights and fog. Everything here
 * draws; nothing here decides anything the simulation depends on.
 *
 * The AO pass reads the `CollisionWorld` the shared loader already built rather than
 * building a second one, which is also why `loadMap` composes the two halves in this
 * order: collision first, then geometry that is lit against it.
 *
 * Nothing else in the codebase is allowed to place a mesh in the world by hand.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { freezeSubtree } from './StaticMatrices';
import * as THREE from 'three';
import type { ProceduralTextures } from '../engine/ProceduralTextures';
import { rememberShadowAuthoring, SHADOW_TIERS } from '../engine/Renderer';
import type { ShadowQuality } from '../../shared/meta/SaveData';
import { writeBasis } from '../../shared/world/ColliderSet';
import type { CollisionWorld } from '../../shared/world/CollisionWorld';
import {
    loadMapCollision,
    type CollisionStats,
    type LoadedCollision,
} from '../../shared/world/MapLoader';
import { PROP_SHAPES } from '../../shared/world/maps/props';
import { MODELLED_PROP_SHAPES } from './PropModels';
import type { Box, LightDef, MapDef, MaterialKey, PropDef, SpawnZone } from '../../shared/world/maps/types';
import { buildBoxGeometry, buildBoxGeometryChunked, type BoxSpec } from './MapMesher';
import { SkyDome } from './SkyDome';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
export interface LoadedMap {
    readonly def: MapDef;
    readonly root: THREE.Group;
    readonly collision: CollisionWorld;
    readonly spawns: readonly SpawnZone[];
    readonly navBounds: Box;
    readonly stats: MapStats;
    dispose(): void;
}

export interface MapStats extends CollisionStats {
    drawCalls: number;
    triangles: number;
    buildMs: number;
    aoMs: number;
    /** How many chunks the build was split into (M11, §6.5). Reported by the build probe. */
    chunks: number;
}

/** Progress out of the chunked build, for a caller that wants to show or measure it. */
export interface MapBuildProgress {
    readonly done: number;
    readonly total: number;
    readonly label: string;
}

/**
 * Everything the build accumulates, as one object the chunks write into.
 *
 * The chunks are sub-generators rather than plain functions, because a chunk boundary *is* a
 * `yield`; what they share is this. `disposables` is the half-built map a cancelled build has
 * to free, and it is the one field whose contents outlive the build either way — into
 * `LoadedMap.dispose` on the normal path, and into the `finally` on the cancelled one.
 */
interface MapBuild {
    readonly root: THREE.Group;
    readonly textures: ProceduralTextures;
    readonly disposables: Array<{ dispose(): void }>;
    drawCalls: number;
    triangles: number;
    aoMs: number;
    done: number;
    total: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** Tessellation target for brush faces, metres. Smaller = better AO, more vertices. */
const BRUSH_FACE_SPACING = 1.6;
const PROP_FACE_SPACING = 0.6;

/**
 * Materials the maps use for *decorative overlays* rather than for structure (post-M8).
 *
 * Trim lips, floor stripes, lane markers, hazard chevrons and ledge edges are all authored
 * as thin brushes laid a centimetre or two proud of the surface they mark. Every map does
 * this and every map states the rule in its own header — "no two coplanar faces" — but a
 * rule enforced by hand across four maps and several hundred brushes is a rule that will be
 * broken, and it had been: the range's bullseye plates were spaced exactly their own
 * thickness apart, so consecutive faces were *precisely* coincident. Coincident faces are
 * the textbook depth-fight, and a depth-fight at close range is the violent per-frame
 * flicker reported post-M8 as models that "jitter and shake as you approach them".
 *
 * The authoring bug is fixed where it was (see `maps/greybox.ts`). This is the guard that
 * stops the next one shipping: a decorative surface is pulled toward the viewer in depth by
 * a fixed offset, so it wins against whatever it is decorating no matter how flush the
 * author left it. It costs nothing — `polygonOffset` is fixed-function — and it is applied
 * by *material* rather than per brush because the brush geometry is merged per material
 * before it ever becomes a mesh.
 */
const TRIM_MATERIALS: ReadonlySet<MaterialKey> = new Set<MaterialKey>(['accent', 'hazard']);
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/**
 * Build a map's meshes, all at once.
 *
 * The single-player path and every existing caller. It drains the generator below without
 * yielding, so it behaves exactly as it did before M11 — one synchronous call, one frame,
 * done. HARD RULE 8 keeps that true: nothing about the solo build changed.
 */
export function loadMap(
    def: MapDef,
    textures: ProceduralTextures,
    shadowQuality: ShadowQuality = 'medium',
): LoadedMap {
    const steps = buildMapChunked(def, textures, shadowQuality);
    let step = steps.next();
    while (step.done !== true) step = steps.next();
    return step.value;
}

/**
 * The same build, as a generator that can be stopped between chunks (M11, §6.5).
 *
 * §6.5: *"The build must be **chunked so it does not stall the frame**. A single synchronous
 * build call will freeze the arena, which is precisely the experience this design exists to
 * avoid."*
 *
 * ## Where the chunk boundaries are, and why there
 *
 * The cost is dominated by the ambient-occlusion bake inside `buildBoxGeometry`, which ray-
 * marches a hemisphere per vertex against the collision world.
 *
 * It was once split **per material group**, because the mesher already merges brushes by
 * material and produces one geometry per group — the natural seam, the build divided the way
 * its output is. That was not enough (2026-12-20). A group is however many brushes share a
 * material, and on Crownstone the stone group is 128 of them and 28,268 vertices: measured,
 * **one chunk of 166.9 ms** out of a 509 ms build, with the whole frame stopped for it. A
 * budget checked between chunks cannot help with a chunk that large.
 *
 * So the bake yields too, every `AO_VERTICES_PER_SLICE` vertices, and the mesher owns that
 * seam — see `buildBoxGeometryChunked`. The threaded continuation this comment used to warn
 * about turned out to be one cursor in one flat loop. A material group is now a run of slices
 * rather than a chunk, and the longest chunk in a build is a slice of it.
 *
 * Props are one chunk per shape-part, and lights are one chunk because they are a handful of
 * object constructions. Neither is anywhere near a frame: the heaviest prop part on Crownstone
 * is under 10 ms, so neither is sliced.
 *
 * A generator rather than a callback chain or a promise per chunk: the caller decides how much
 * to do per frame, the whole thing is cancellable by simply not calling `next` again, and
 * every local stays on the stack instead of becoming a field on a state machine object.
 */
export function* buildMapChunked(
    def: MapDef,
    textures: ProceduralTextures,
    shadowQuality: ShadowQuality = 'medium',
): Generator<MapBuildProgress, LoadedMap> {
    const t0 = performance.now();
    const root = new THREE.Group();
    root.name = `map:${def.id}`;

    // ---- 1. collision, from the shared loader -------------------------------
    const loaded: LoadedCollision = loadMapCollision(def);
    const collision = loaded.collision;

    const byMaterial = groupBrushesByMaterial(def, textures);
    // Chunk count is known up front, so a progress bar is a real fraction rather than a guess.
    // + 2: the lights chunk and the sky chunk, neither of which is per material or per prop.
    const build = newMapBuild(root, textures, byMaterial.size + countPropParts(def) + 2);
    let completed = false;

    /**
     * A cancelled build must not leak its GPU memory.
     *
     * Calling `.return()` on a suspended generator runs this `finally`, which is the only hook
     * there is for cleaning up work a half-finished build has already done. Without it, a build
     * abandoned mid-flight — a player disconnecting, an allocation failing after the `Prepare`
     * went out — drops its geometries and materials on the floor, and those live on the GPU for
     * the life of the page rather than being collected.
     *
     * Guarded on `completed` so the normal path does not dispose the map it just built.
     */
    try {
        // The collision load and the grouping above are a chunk of their own. Without this the
        // first `next` was the prologue *and* the first material group, which is two pieces of
        // work in one and the harder of the two to see in a report.
        yield { done: build.done, total: build.total, label: 'collision' };
        yield* meshBrushes(build, byMaterial, collision);
        yield* meshProps(build, def);

        addLights(build, def, shadowQuality);
        build.done++;
        yield { done: build.done, total: build.total, label: 'lights' };

        addSky(build, def);
        freezeSubtree(root);
        build.done++;
        yield { done: build.done, total: build.total, label: 'sky' };

        // The build succeeded; the `finally` below must not dispose what we are handing back.
        completed = true;
        const disposables = build.disposables;
        return {
            def,
            root,
            collision,
            spawns: loaded.spawns,
            navBounds: loaded.navBounds,
            stats: mapStats(build, loaded, t0),
            dispose(): void {
                for (const d of disposables) d.dispose();
                root.clear();
            },
        };
    } finally {
        if (!completed) {
            for (const d of build.disposables) d.dispose();
            root.clear();
        }
    }
}

/**
 * Apply a map's ambient block to the scene. Kept here so maps own their look.
 *
 * **`scene.background` is no longer the sky** (round 5, F2). `SkyDome` covers every direction
 * from the far plane, so nothing that reaches a pixel comes from here any more; the line stays
 * because it is still the *clear* colour, and a frame that started on `Renderer`'s fixed
 * `0x0c0e11` would flash the wrong dark grey on any frame the dome did not cover — a resize
 * between the clear and the draw, or a pass that skips the sky layer. Keeping it at `fogColor`
 * means the fallback is the same colour as the horizon rather than a colour from nowhere.
 *
 * The report is what it used to be: *"`scene.background` is the fog colour and that is the
 * whole sky."* It was, and now it is only the floor under one.
 */
export function applyAmbient(scene: THREE.Scene, def: MapDef): void {
    scene.background = new THREE.Color(def.ambient.fogColor);
    scene.fog = new THREE.Fog(def.ambient.fogColor, def.ambient.fogNear, def.ambient.fogFar);
}
//#endregion

// ====================================== INTERNAL HELPERS ====================================== \\
//#region Internal Helpers
/**
 * Shape-parts this map will mesh, counted before any are built.
 *
 * Only so the chunk total is known up front and progress is a real fraction. Counted rather
 * than estimated because the alternative is a progress bar that jumps backwards.
 */
function countPropParts(def: MapDef): number {
    const shapes = new Set(def.props.map((p) => p.shape));
    let parts = 0;
    // `isDrawnPart` and not `parts.length`: a modelled prop's boxes are collision and are not
    // meshed, and counting them would make the progress bar promise chunks that never arrive.
    for (const shape of shapes) parts += PROP_SHAPES[shape].parts.filter(isDrawnPart).length;
    return parts;
}

/**
 * Whether a prop part is meshed (2026-09-27).
 *
 * A `hidden` part is a collider the renderer does not draw — the resupply station's boxes,
 * with `PropModels` standing the pile over them. The flag is only honoured for a shape that
 * actually has a model: a shape that lost its geometry and gained nothing would be an invisible
 * wall, and this is the line that makes that impossible rather than merely unlikely.
 */
function isDrawnPart(part: { hidden?: boolean }): boolean {
    return part.hidden !== true;
}

/** The build's running totals, with the chunk count it already knows. */
function newMapBuild(root: THREE.Group, textures: ProceduralTextures, total: number): MapBuild {
    return { root, textures, disposables: [], drawCalls: 0, triangles: 0, aoMs: 0, done: 0, total };
}

/** What the build counted, on top of what the shared loader counted. */
function mapStats(build: MapBuild, loaded: LoadedCollision, t0: number): MapStats {
    return {
        ...loaded.stats,
        drawCalls: build.drawCalls,
        triangles: Math.round(build.triangles),
        buildMs: performance.now() - t0,
        aoMs: build.aoMs,
        chunks: build.total,
    };
}

/**
 * The brushes as mesher input.
 *
 * Grouped before meshing rather than after, so each `buildBoxGeometryChunked` call covers one
 * material and produces one geometry. The grouping is not what keeps the build off the frame
 * — the mesher's own slices do that — but it is what makes a merged mesh per material
 * possible at all, and it is still the seam a step of the progress bar is earned at.
 */
function groupBrushesByMaterial(def: MapDef, textures: ProceduralTextures): Map<string, BrushGroup> {
    const byMaterial = new Map<string, BrushGroup>();
    const basisScratch = new Float32Array(9);
    for (const brush of def.brushes) {
        // A hidden brush is a collider the picture does not include (imported maps).
        if (brush.hidden === true) continue;
        const basis = new Float32Array(9);
        writeBasis(brush.rotationY, brush.rotationX ?? 0, brush.rotationZ ?? 0, basisScratch);
        basis.set(basisScratch);
        const spec: BoxSpec = {
            cx: brush.position.x,
            cy: brush.position.y,
            cz: brush.position.z,
            hx: brush.size.x * 0.5,
            hy: brush.size.y * 0.5,
            hz: brush.size.z * 0.5,
            basis,
            material: brush.material,
            uvScale: brush.uvScale ?? textures.get(brush.material).worldScale,
        };
        // A layer is a depth offset on the whole mesh, so each (material, layer) is its own mesh.
        const layer = brush.layer ?? 0;
        const id = layer > 0 ? `${brush.material}#${String(layer)}` : brush.material;
        const group = byMaterial.get(id);
        if (group === undefined) byMaterial.set(id, { material: brush.material, layer, specs: [spec] });
        else group.specs.push(spec);
    }
    return byMaterial;
}

/** The brushes of one material at one layer: they are merged into one mesh. */
interface BrushGroup {
    readonly material: MaterialKey;
    readonly layer: number;
    readonly specs: BoxSpec[];
}

/**
 * ---- 2. brush meshes, a slice of a material at a time --------------------
 *
 * `done` moves once per material group, as it always has, and the slices in between report the
 * group they are inside with the same count. A progress bar therefore steps exactly as it used
 * to; what changed is that the frame under it keeps moving while a step is being earned.
 *
 * `next` is called here rather than by a `for...of`, so the time inside the mesher is timed and
 * the time the caller spent away from it is not — `aoMs` is still the bake and nothing else.
 */
function* meshBrushes(
    build: MapBuild,
    byMaterial: ReadonlyMap<string, BrushGroup>,
    collision: CollisionWorld,
): Generator<MapBuildProgress, void> {
    for (const [id, { layer, specs }] of byMaterial) {
        const steps = buildBoxGeometryChunked(specs, collision, BRUSH_FACE_SPACING);
        let built: Map<MaterialKey, THREE.BufferGeometry> | null = null;
        while (built === null) {
            const aoStart = performance.now();
            const step = steps.next();
            build.aoMs += performance.now() - aoStart;
            if (step.done === true) built = step.value;
            else yield { done: build.done, total: build.total, label: `brushes:${id}` };
        }

        for (const [key, geometry] of built) {
            const mesh = new THREE.Mesh(geometry, makeMaterial(build.textures, key, layer));
            mesh.name = layer > 0 ? `brushes:${key}#${String(layer)}` : `brushes:${key}`;
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            mesh.matrixAutoUpdate = false;
            mesh.updateMatrix();
            adoptMesh(build, mesh, geometry, (geometry.getIndex()?.count ?? 0) / 3);
        }

        build.done++;
        yield { done: build.done, total: build.total, label: `brushes:${id}` };
    }
}

/** ---- 3. props, instanced ------------------------------------------------ */
function* meshProps(build: MapBuild, def: MapDef): Generator<MapBuildProgress, void> {
    const byShape = new Map<string, PropDef[]>();
    for (const p of def.props) {
        const list = byShape.get(p.shape);
        if (list === undefined) byShape.set(p.shape, [p]);
        else list.push(p);
    }

    for (const [shapeId, placements] of byShape) {
        yield* meshPropShape(build, shapeId, placements);
    }
}

/** Every drawn part of one shape, as one chunk each. */
function* meshPropShape(
    build: MapBuild,
    shapeId: string,
    placements: readonly PropDef[],
): Generator<MapBuildProgress, void> {
    const shape = PROP_SHAPES[shapeId as keyof typeof PROP_SHAPES];
    const modelled = MODELLED_PROP_SHAPES.has(shapeId);
    for (let partIndex = 0; partIndex < shape.parts.length; partIndex++) {
        const part = shape.parts[partIndex];
        if (part === undefined) continue;
        // Hidden means "collides, is not drawn" — and only where a model is going to cover it.
        if (modelled && !isDrawnPart(part)) continue;
        const name = `prop:${shapeId}:${partIndex}`;
        if (!addPropPart(build, name, part, placements)) continue;

        build.done++;
        yield { done: build.done, total: build.total, label: name };
    }
}

/** One shape-part as an instanced mesh, or false when the part meshed to nothing. */
function addPropPart(
    build: MapBuild,
    name: string,
    part: (typeof PROP_SHAPES)[keyof typeof PROP_SHAPES]['parts'][number],
    placements: readonly PropDef[],
): boolean {
    const identity = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const geometries = buildBoxGeometry(
        [
            {
                cx: part.offset.x,
                cy: part.offset.y,
                cz: part.offset.z,
                hx: part.size.x * 0.5,
                hy: part.size.y * 0.5,
                hz: part.size.z * 0.5,
                basis: identity,
                material: part.material,
                uvScale: build.textures.get(part.material).worldScale,
            },
        ],
        null,
        PROP_FACE_SPACING,
    );
    const geometry = geometries.get(part.material);
    if (geometry === undefined) return false;

    const mesh = new THREE.InstancedMesh(geometry, makeMaterial(build.textures, part.material), placements.length);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    writeInstanceMatrices(mesh, placements);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    adoptMesh(build, mesh, geometry, ((geometry.getIndex()?.count ?? 0) / 3) * placements.length);
    return true;
}

/** Each placement's position and heading, composed straight into the instance buffer. */
function writeInstanceMatrices(mesh: THREE.InstancedMesh, placements: readonly PropDef[]): void {
    const instanceMatrix = new THREE.Matrix4();
    const instanceQuat = new THREE.Quaternion();
    const instancePos = new THREE.Vector3();
    const instanceScale = new THREE.Vector3(1, 1, 1);
    const yAxis = new THREE.Vector3(0, 1, 0);
    for (let i = 0; i < placements.length; i++) {
        const p = placements[i];
        if (p === undefined) continue;
        instancePos.set(p.position.x, p.position.y, p.position.z);
        instanceQuat.setFromAxisAngle(yAxis, p.rotationY);
        instanceMatrix.compose(instancePos, instanceQuat, instanceScale);
        mesh.setMatrixAt(i, instanceMatrix);
    }
}

/** Into the root, onto the dispose list, and onto the two counters `MapStats` reports. */
function adoptMesh(build: MapBuild, mesh: THREE.Mesh, geometry: THREE.BufferGeometry, triangles: number): void {
    build.root.add(mesh);
    build.disposables.push(geometry);
    build.disposables.push(mesh.material as THREE.Material);
    build.drawCalls++;
    build.triangles += triangles;
}

/** ---- 4. lights ---------------------------------------------------------- */
function addLights(build: MapBuild, def: MapDef, shadowQuality: ShadowQuality): void {
    for (const light of def.lights) {
        switch (light.kind) {
            case 'hemisphere': {
                const l = new THREE.HemisphereLight(light.skyColor, light.groundColor, light.intensity);
                build.root.add(l);
                break;
            }
            case 'directional': {
                addDirectionalLight(build, light, def, shadowQuality);
                break;
            }
            case 'point': {
                const l = new THREE.PointLight(light.color, light.intensity, light.distance, light.decay);
                l.position.set(light.position.x, light.position.y, light.position.z);
                build.root.add(l);
                break;
            }
        }
    }
}

/** The key light, stood sixty metres back along its own direction and aimed at the map. */
function addDirectionalLight(
    build: MapBuild,
    light: Extract<LightDef, { kind: 'directional' }>,
    def: MapDef,
    shadowQuality: ShadowQuality,
): void {
    const l = new THREE.DirectionalLight(light.color, light.intensity);
    const dir = new THREE.Vector3(light.direction.x, light.direction.y, light.direction.z).normalize();
    const center = new THREE.Vector3(
        (def.navBounds.min.x + def.navBounds.max.x) * 0.5,
        (def.navBounds.min.y + def.navBounds.max.y) * 0.5,
        (def.navBounds.min.z + def.navBounds.max.z) * 0.5,
    );
    l.position.copy(center).addScaledVector(dir, -60);
    l.target.position.copy(center);
    build.root.add(l.target);
    l.castShadow = light.castShadow;
    if (light.castShadow) configureShadow(l, light, shadowQuality);
    build.root.add(l);
    /**
     * The light is disposed with the map (M15, A3 — found by the backdrop's build/dispose
     * cycle). `root.clear()` takes the light out of the scene but never frees its shadow
     * map: `DirectionalLight.dispose` is what releases the render target the first
     * shadow pass allocated, and without it every map build left one behind —
     * `renderer.info.memory.textures` rose by the shadow map's two textures on every
     * MENU ↔ MATCH cycle, on a tree that built a map only when a match started.
     */
    build.disposables.push(l);
}

/** The tier the player chose, applied to what the map authored. */
function configureShadow(
    l: THREE.DirectionalLight,
    light: Extract<LightDef, { kind: 'directional' }>,
    shadowQuality: ShadowQuality,
): void {
    const e = light.shadowExtent;
    // M8: the tier the player chose, not a constant. `SHADOW_TIERS` scales the map's
    // own softness rather than replacing it, so Dunes stays harder than Foundry at
    // every quality level.
    const tier = SHADOW_TIERS[shadowQuality];
    const size = tier.size === 0 ? 1024 : tier.size;
    l.castShadow = tier.size > 0;
    l.shadow.mapSize.set(size, size);
    l.shadow.camera.left = -e;
    l.shadow.camera.right = e;
    l.shadow.camera.top = e;
    l.shadow.camera.bottom = -e;
    l.shadow.camera.near = 1;
    l.shadow.camera.far = 160;
    // Constant bias handles the depth quantisation; normalBias handles the
    // grazing-angle acne that a pure constant bias would need to be huge for.
    // Both are per-map overridable from M8: Depot's night key is weak enough that
    // the acne Foundry never shows is the brightest thing in the frame.
    l.shadow.bias = light.shadowBias ?? -0.0004;
    // Round 3: scaled by the tier, because the distance this has to cover is one
    // shadow texel and a texel is a function of the map size. See `SHADOW_TIERS`.
    const authoredNormalBias = light.shadowNormalBias ?? 0.035;
    l.shadow.normalBias = authoredNormalBias * tier.biasScale;
    // PCF taps are spread by this radius; it is where shadow softness comes from
    // now that PCFSoftShadowMap is gone. Midday sun wants a much smaller number
    // than an industrial skylight does.
    const authoredRadius = light.shadowRadius ?? 2.5;
    l.shadow.radius = authoredRadius * (tier.radiusScale === 0 ? 1 : tier.radiusScale);
    // Remember what the map asked for, so a later quality change scales the intent
    // rather than compounding on the previous scaling.
    rememberShadowAuthoring(l.shadow, authoredRadius, light.castShadow, authoredNormalBias);
    l.shadow.camera.updateProjectionMatrix();
}

/**
 * The sky, built after the lights because it reads one of them (round 5, F2).
 *
 * In the map's own root rather than added to the scene beside `applyAmbient`, for the
 * reason the particulate is: `dispose` walks one list and clears one group, and a second
 * thing hanging off the scene is a second thing to forget on a map change.
 */
function addSky(build: MapBuild, def: MapDef): void {
    const sky = new SkyDome(def);
    sky.mesh.matrixAutoUpdate = false;
    sky.mesh.updateMatrix();
    build.root.add(sky.mesh);
    build.disposables.push(sky);
    build.drawCalls++;
    build.triangles += sky.triangleCount;
}

function makeMaterial(textures: ProceduralTextures, key: MaterialKey, layer = 0): THREE.Material {
    const profile = textures.get(key);
    const trim = TRIM_MATERIALS.has(key);
    return new THREE.MeshLambertMaterial({
        map: profile.texture,
        /**
         * The relief half of the same procedural material, or null where the material's
         * pattern is paint rather than depth.
         *
         * Lambert takes a normal map even with no BRDF behind it: the map bends the diffuse
         * term, and the diffuse term is the whole lighting model here. So a brick wall gets
         * its mortar courses lit as grooves without any of the cost the comment below is
         * about, and without a byte of download — the map is derived at boot from the colour
         * tile that was already being painted.
         */
        normalMap: profile.normal,
        vertexColors: true,
        // Lambert keeps the frame budget honest on integrated graphics; the surface
        // interest comes from the procedural maps and the baked AO, not from a BRDF.
        dithering: true,
        // Negative offset pulls the fragment toward the camera in depth without moving the
        // geometry, so nothing about collision, AO or the navmesh changes.
        // A layered brush stacks its own offset on the trim's, the studio's rule: higher wins.
        polygonOffset: trim || layer > 0,
        polygonOffsetFactor: (trim ? -2 : 0) - layer,
        polygonOffsetUnits: (trim ? -2 : 0) - 4 * layer,
    });
}
//#endregion
