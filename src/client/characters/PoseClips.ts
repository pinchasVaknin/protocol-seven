/**
 * The hand-made clips a match plays, by what they are for.
 *
 * Each is a file in `poses/`, made and changed in the body animator page (`npm run dev`, then
 * `/probes/body-animator.html`) or in a text editor. Changing one of those files is all it takes
 * to change what a match draws.
 */

// ========================================== IMPORTS =========================================== \\
//#region Imports
import { readPoseClip } from './PoseClip';
import knifeSwing from './poses/knifeSwing.json';
import shieldCarry from './poses/shieldCarry.json';
import weaponSwap from './poses/weaponSwap.json';
import workOnBomb from './poses/workOnBomb.json';
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/** A stab. Fitted to the swing the simulation has. */
export const KNIFE_SWING = readPoseClip(knifeSwing);
/** One weapon put down and another brought up. */
export const WEAPON_SWAP = readPoseClip(weaponSwap);
/** Planting or defusing, for as long as it takes. */
export const WORK_ON_BOMB = readPoseClip(workOnBomb);
/** The riot shield held out on the left arm, and the pistol beside it. */
export const SHIELD_CARRY = readPoseClip(shieldCarry);
//#endregion
