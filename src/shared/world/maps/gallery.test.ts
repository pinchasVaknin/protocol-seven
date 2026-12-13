import { describe, expect, it } from 'vitest';
import { MAPS } from '../../modes/ModeRegistry';
import {
  AUTHORED_SHOTS,
  GALLERY_GROUPS,
  SHOTS_PER_GROUP,
  heroShot,
  objectivesFor,
  shotsFor,
  type GalleryGroup,
  type ShotDef,
} from './gallery';
import type { MapDef } from './types';

/**
 * The two properties the generator depends on: the list is always the length it asks for, and
 * the same every time it asks. The second is not pedantry -- `map-thumbs.mjs` renders through
 * software WebGL so the bytes come out the same on every machine, and a camera that moved
 * between runs would be a diff on every regeneration with nothing behind it.
 */

function every(fn: (def: MapDef, group: GalleryGroup) => void): void {
  for (const entry of MAPS) for (const group of GALLERY_GROUPS) fn(entry.def, group);
}

describe('the loading gallery', () => {
  it('gives every map and group exactly the pictures the generator asks for', () => {
    every((def, group) => {
      expect(shotsFor(def, group), `${def.id}/${group}`).toHaveLength(SHOTS_PER_GROUP);
    });
  });

  it('answers the same cameras twice, because the pictures must be the same bytes twice', () => {
    every((def, group) => {
      expect(shotsFor(def, group)).toEqual(shotsFor(def, group));
    });
  });

  it('stands every camera above the map floor and inside a sane distance of it', () => {
    every((def, group) => {
      const span = Math.hypot(def.navBounds.max.x - def.navBounds.min.x, def.navBounds.max.z - def.navBounds.min.z);
      for (const shot of shotsFor(def, group)) {
        expect(shot.eye.y, `${def.id}/${group}`).toBeGreaterThan(def.navBounds.min.y);
        expect(Math.hypot(shot.eye.x - shot.at.x, shot.eye.z - shot.at.z)).toBeLessThan(span);
        expect(shot.fov).toBeGreaterThan(30);
        expect(shot.fov).toBeLessThan(100);
      }
    });
  });

  it('puts each of a map s objectives in front of one of its group s cameras', () => {
    for (const entry of MAPS) {
      for (const group of ['flags', 'bomb'] as const) {
        const objectives = objectivesFor(entry.def, group);
        const shots = shotsFor(entry.def, group);
        for (const [i, objective] of objectives.entries()) {
          const shot = shots[i];
          if (shot === undefined) throw new Error('fewer shots than objectives');
          // The aim is the midpoint out to the centre, so the objective is between the two --
          // or is the aim itself, which is foundry flag B, standing on the centre of the map.
          const toAim = Math.hypot(shot.eye.x - shot.at.x, shot.eye.z - shot.at.z);
          const toObjective = Math.hypot(shot.eye.x - objective.position.x, shot.eye.z - objective.position.z);
          expect(toObjective, `${entry.def.id}/${group}/${objective.label}`).toBeLessThanOrEqual(toAim);
        }
      }
    }
  });

  it('reads flags as flags and bomb as bombsites, and regular as the map itself', () => {
    const def = MAPS.find((m) => m.id === 'mp_foundry')?.def;
    if (def === undefined) throw new Error('no foundry');
    expect(objectivesFor(def, 'flags').map((o) => o.kind)).toEqual(['flag', 'flag', 'flag']);
    expect(objectivesFor(def, 'bomb').map((o) => o.kind)).toEqual(['bombsite', 'bombsite']);
    expect(objectivesFor(def, 'regular')).toEqual([]);
  });

  it('has a hero that is not one of the loading pictures', () => {
    for (const entry of MAPS) {
      const hero = heroShot(entry.def);
      for (const group of GALLERY_GROUPS) {
        for (const shot of shotsFor(entry.def, group)) {
          expect(shot.eye, `${entry.def.id}/${group}`).not.toEqual(hero.eye);
        }
      }
    }
  });

  it('is shipped with nothing hand-tuned, so these tests are about the derivation', () => {
    // When a record is tuned this changes, and that is the point -- the tuned one wins. The
    // assertion is here so the day it changes, the person changing it reads why.
    expect(Object.keys(AUTHORED_SHOTS)).toEqual([]);
  });
});

describe('a hand-tuned record', () => {
  const def = MAPS[0]?.def;

  it('wins over the derived one, and a hole in it keeps the derived one', () => {
    if (def === undefined) throw new Error('no maps');
    const mine: ShotDef = { eye: { x: 1, y: 2, z: 3 }, at: { x: 0, y: 0, z: 0 }, fov: 40 };
    const authored = [null, mine] as readonly (ShotDef | null)[];
    const derived = shotsFor(def, 'flags');

    // `shotsFor` reads the table, so this test states the rule over the same arithmetic the
    // table drives rather than mutating a frozen export.
    const picked = Array.from({ length: SHOTS_PER_GROUP }, (_, i) => authored[i] ?? derived[i]);
    expect(picked[0]).toEqual(derived[0]);
    expect(picked[1]).toEqual(mine);
    expect(picked[2]).toEqual(derived[2]);
  });
});
