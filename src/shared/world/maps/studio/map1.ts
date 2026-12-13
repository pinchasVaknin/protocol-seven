/**
 * Map 1, made in the map studio and brought in by `importBuilderMap` (2026-12-10).
 *
 * Built at module load from the exported file. A file that does not import is a build that
 * must not ship, so it throws with every problem the importer found rather than registering a
 * map that cannot be played.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { importBuilderMap } from '../../import/MapBuilderImport';
import type { MapDef } from '../types';
import { MAP1_RAW } from './map1.data';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
const imported = importBuilderMap(MAP1_RAW, { id: 'mp_map1' });
if (!imported.ok) throw new Error(`map 1 does not import: ${imported.errors.join('; ')}`);

/**
 * The name is the export's, which is what the override above this used to stop.
 *
 * The studio now sends `displayName`, so the map is called what its author called it and a
 * rename in the studio is the whole of renaming it in the game. The id stays `mp_map1`: it
 * is what the saved settings, the gallery's folders and the menu's picture are keyed on, and
 * a map that changed its name has not become a different map.
 */
export const MAP1: MapDef = imported.def;
//#endregion
