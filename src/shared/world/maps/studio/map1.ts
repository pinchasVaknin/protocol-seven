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
 * The file's name is Hebrew; the game's menus are English capitals.
 *
 * Temporary. `importBuilderMap` already prefers a `displayName` field, so the day the studio
 * exports one this override comes out and the name arrives with the map. Map 2 should not be
 * given a line of its own here.
 */
export const MAP1: MapDef = { ...imported.def, name: 'MAP 1' };
//#endregion
