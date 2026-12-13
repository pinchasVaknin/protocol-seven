/**
 * The scene a map's pictures are taken in, shared by the generator and the tuner (2026-12-13).
 *
 * `mapThumb.ts` renders the committed JPEGs and `galleryTuner.ts` is where a human frames
 * them. If those two built their scenes apart, the tuner would be showing a picture of
 * something slightly else -- a different light, a different aspect, a map without its models
 * -- and a tuner you cannot trust is worse than no tuner, because its numbers look right.
 * So the scene is built once, here, and both ask this for it.
 *
 * ## What is in it
 *
 * `MenuBackdrop`'s build with the fight off, plus the map's model files, which the backdrop
 * does not load: behind a menu they would be megabytes, and in a picture of the map they are
 * most of the map. Map 1 is 370 placements over 38 files, and without them its picture is a
 * green field with a wall in it.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import * as THREE from 'three';
import { findMap } from '../../shared/modes/ModeRegistry';
import type { MapDef } from '../../shared/world/maps/types';
import type { ShotDef } from '../../shared/world/maps/gallery';
import { CharacterAssetService } from '../characters/CharacterAssetService';
import { ProceduralTextures } from '../engine/ProceduralTextures';
import { Renderer } from '../engine/Renderer';
import { MapModels } from '../world/MapModels';
import { MenuBackdrop } from '../world/MenuBackdrop';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** The picture's size. The hero panel shows it at 1 536 wide on the frame; the cards crop it. */
export const PICTURE_WIDTH = 1536;

export const PICTURE_HEIGHT = 864;

/** The one aspect every picture and every preview of one is framed at. */
export const PICTURE_ASPECT = PICTURE_WIDTH / PICTURE_HEIGHT;

/** Seconds of frames run before a picture is taken, so the particulate is off its seed. */
const ELAPSED_SECONDS = 6;

const DT = 1 / 60;
//#endregion

// ========================================== TYPES ============================================= \\
//#region Types
export interface PictureScene {
  readonly def: MapDef;
  readonly scene: THREE.Scene;
  readonly renderer: Renderer;

  /** The build, the model files and the settling frames. Done once however many pictures. */
  settled: () => Promise<void>;

  /** A camera stood where a shot says and aimed where it says. */
  cameraFor: (shot: ShotDef, aspect?: number) => THREE.PerspectiveCamera;

  dispose: () => void;
}
//#endregion

// ===================================== EXPORTED FUNCTIONS ===================================== \\
//#region Exported Functions
/** Build the picture scene for one map onto `canvas`. Throws if the map id is not a map. */
export function buildPictureScene(canvas: HTMLCanvasElement, mapId: string): PictureScene {
  const entry = findMap(mapId);
  const renderer = new Renderer(canvas);
  const scene = new THREE.Scene();
  // The map is built at 'high' below; the renderer's tier follows once it is in the scene.
  renderer.setShadowQuality('high', scene);
  const backdrop = new MenuBackdrop({
    scene,
    textures: new ProceduralTextures(renderer.three),
    shadowQuality: () => 'high',
    characterAssets: new CharacterAssetService(),
    anisotropy: () => 1,
  });
  // The picture is the map: no bodies, no fight.
  backdrop.combat = false;
  backdrop.prepare(entry.id);

  const models = new MapModels();
  let settling: Promise<void> | null = null;

  async function settle(): Promise<void> {
    const deadline = performance.now() + 60_000;
    while (backdrop.frame(DT, PICTURE_ASPECT) === null) {
      if (performance.now() > deadline) throw new Error(`map picture: "${entry.id}" did not build within 60 s`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const root = backdrop.world?.root;
    if (root !== undefined && (entry.def.models?.length ?? 0) > 0) {
      const drawn = await models.load(root, entry.def);
      if (drawn === 0) throw new Error(`map picture: "${entry.id}" lists models and not one of them loaded`);
    }
    const frames = Math.round(ELAPSED_SECONDS / DT);
    for (let i = 0; i < frames; i++) backdrop.frame(DT, PICTURE_ASPECT);
  }

  return {
    def: entry.def,
    scene,
    renderer,
    settled: (): Promise<void> => {
      settling ??= settle();
      return settling;
    },
    cameraFor: (shot: ShotDef, aspect = PICTURE_ASPECT): THREE.PerspectiveCamera => {
      const camera = new THREE.PerspectiveCamera(shot.fov, aspect, 0.1, 2000);
      camera.position.set(shot.eye.x, shot.eye.y, shot.eye.z);
      camera.lookAt(shot.at.x, shot.at.y, shot.at.z);
      return camera;
    },
    dispose: (): void => {
      models.dispose();
      backdrop.dispose();
    },
  };
}
//#endregion
