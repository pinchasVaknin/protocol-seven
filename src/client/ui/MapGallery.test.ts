import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    FADE_IN_SECONDS,
    FADE_OUT_SECONDS,
    HOLD_SECONDS,
    MapGallery,
    MINIMUM_PICTURES,
    PICTURE_SECONDS,
} from './MapGallery';
import { FakeElement, installFakeDom, type FakeDom } from './testing/dom';

/**
 * The map's own pictures, shown while it loads (fix plan §2.4).
 *
 * Three promises are pinned here, because all three were defects before it existed: the
 * pictures are of the map being loaded and of the objective the mode is played over, the
 * rotation is driven by the render pass rather than by a clock of its own, and the bar is
 * the real readiness it was handed.
 */

let env: FakeDom;

beforeEach(() => {
    env = installFakeDom();
});

afterEach(() => {
    env.restore();
});

// ---------------------------------------------------------------------------- the rig

interface Rig {
    readonly gallery: MapGallery;
    readonly host: FakeElement;
    readonly root: FakeElement;
}

function rig(): Rig {
    const host = new FakeElement('div');
    const gallery = new MapGallery(host as unknown as HTMLElement);
    return { gallery, host, root: host.children[0]! };
}

function find(root: FakeElement, token: string): FakeElement {
    const hit = root.querySelector(`.${token}`);
    if (hit === null) throw new Error(`no .${token}`);
    return hit;
}

function shot(r: Rig): FakeElement {
    return find(r.root, 'op-gallery__shot');
}

function opacity(r: Rig): number {
    return Number(shot(r).style['opacity'] ?? '0');
}

/** Where the round has flown to, as the style says it. */
function flown(r: Rig): string {
    return find(r.root, 'op-gallery__round').style['left'] ?? '';
}

// ---------------------------------------------------------------------------- the surface

describe('MapGallery: the surface it builds', () => {
    it('mounts one hidden screen on the host', () => {
        const r = rig();

        expect(r.host.children).toHaveLength(1);
        expect(r.root.className).toBe('op-gallery');
        expect(r.root.hidden).toBe(true);
        expect(r.gallery.visible).toBe(false);
    });

    it('is a picture, the map\'s name, and the range the meter is shot down', () => {
        const r = rig();

        expect(r.root.children.map((c) => c.className)).toEqual([
            'op-gallery__shot',
            'op-gallery__caption',
            'op-gallery__range',
        ]);
    });

    it('leaves the picture out of the accessibility tree, because the caption says it', () => {
        const r = rig();

        expect(shot(r).alt).toBe('');
    });
});

// ---------------------------------------------------------------------------- the pictures

describe('MapGallery: whose pictures it shows', () => {
    it('shows this map, named, from the group its mode is played over', () => {
        const r = rig();

        r.gallery.show('mp_foundry', 'DOM');

        expect(r.gallery.visible).toBe(true);
        expect(shot(r).src).toBe('/maps/mp_foundry/flags/00.jpg');
        expect(find(r.root, 'op-gallery__caption').textContent).toBe('FOUNDRY');
    });

    it('shows the bomb sites for Search & Destroy and the wide views otherwise', () => {
        const snd = rig();
        snd.gallery.show('mp_depot', 'SND');
        expect(shot(snd).src).toBe('/maps/mp_depot/bomb/00.jpg');

        const tdm = rig();
        tdm.gallery.show('mp_depot', 'TDM');
        expect(shot(tdm).src).toBe('/maps/mp_depot/regular/00.jpg');
    });

    it('falls back to the hero for a map the generator shot no groups for', () => {
        // The Shooting Range has no objectives, so there was never a camera to point.
        const r = rig();

        r.gallery.show('mp_testbed', 'TDM');
        r.gallery.update(PICTURE_SECONDS * 3, 0);

        expect(shot(r).src).toBe('/maps/mp_testbed.jpg');
    });

    it('names a map this build does not know by its id rather than throwing', () => {
        const r = rig();

        r.gallery.show('mp_from_the_future', 'TDM');

        expect(find(r.root, 'op-gallery__caption').textContent).toBe('mp_from_the_future');
        expect(shot(r).src).toBe('/maps/mp_from_the_future.jpg');
    });
});

// ---------------------------------------------------------------------------- the rotation

describe('MapGallery: the rotation, on the render pass own clock', () => {
    it('opens from black rather than cutting in', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        expect(opacity(r)).toBe(0);
        r.gallery.update(FADE_IN_SECONDS / 2, 0);
        expect(opacity(r)).toBeCloseTo(0.5, 2);
        r.gallery.update(FADE_IN_SECONDS / 2, 0);
        expect(opacity(r)).toBe(1);
    });

    it('holds at full, then goes back down to black before the next one', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        r.gallery.update(FADE_IN_SECONDS, 0);
        expect(opacity(r)).toBe(1);
        r.gallery.update(HOLD_SECONDS - 0.01, 0);
        expect(opacity(r)).toBe(1);
        r.gallery.update(0.01 + FADE_OUT_SECONDS / 2, 0);
        expect(opacity(r)).toBeCloseTo(0.5, 2);
    });

    it('advances to the next picture, and counts the one it finished', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'DOM');
        expect(r.gallery.shown).toBe(0);

        r.gallery.update(PICTURE_SECONDS, 0);

        expect(shot(r).src).toBe('/maps/mp_foundry/flags/01.jpg');
        expect(r.gallery.shown).toBe(1);
        // Out of the black again, not carried over at full.
        expect(opacity(r)).toBe(0);
    });

    it('wraps round the group rather than running out of pictures', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'DOM');

        // Driven at 60 Hz, the way the render pass drives it, until five whole pictures have
        // been seen: a period that is not an exact number of frames is the ordinary case, and
        // the frame that carries a picture over is the one that starts the next.
        const cap = Math.ceil(PICTURE_SECONDS * 6 * 60);
        for (let i = 0; i < cap && r.gallery.shown < 5; i++) r.gallery.update(1 / 60, 0);

        expect(shot(r).src).toBe('/maps/mp_foundry/flags/00.jpg');
        expect(r.gallery.shown).toBe(5);
    });

    it('stands still when the frame loop does, instead of running on a clock of its own', () => {
        // The whole reason it takes `dt`: a background tab stops rendering, and a slideshow
        // that kept going there would report pictures nobody was shown.
        const r = rig();
        r.gallery.show('mp_foundry', 'DOM');

        for (let i = 0; i < 100; i++) r.gallery.update(0, 0);

        expect(r.gallery.shown).toBe(0);
        expect(opacity(r)).toBe(0);
    });

    it('counts one picture for one frame, however long that frame was', () => {
        // `Game.draw` does not clamp its `dt`: a tab hidden for a minute comes back with one.
        const r = rig();
        r.gallery.show('mp_foundry', 'DOM');

        r.gallery.update(60, 0);

        expect(r.gallery.shown).toBe(1);
        expect(shot(r).src).toBe('/maps/mp_foundry/flags/01.jpg');
        // And it starts that picture from the beginning rather than part-way through it.
        expect(opacity(r)).toBe(0);
    });

    it('does nothing at all while it is down', () => {
        const r = rig();

        r.gallery.update(PICTURE_SECONDS * 4, 1);

        expect(r.gallery.shown).toBe(0);
        expect(r.gallery.visible).toBe(false);
    });

    it('asks for at least two whole pictures, which is the least that reads as a look', () => {
        expect(MINIMUM_PICTURES).toBe(2);
    });
});

// ---------------------------------------------------------------------------- the bar

describe('MapGallery: the meter is the readiness it was handed', () => {
    it('flies the round as far down the range as the work has got', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        r.gallery.update(0.016, 0.42);

        expect(flown(r)).toBe('42.0%');
        expect(find(r.root, 'op-gallery__trail').style['width']).toBe('42.0%');
    });

    it('strikes the target only when the work is actually done', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        r.gallery.update(0.016, 0.99);
        expect(find(r.root, 'op-gallery__range').dataset['hit']).toBe('0');

        r.gallery.update(0.016, 1);
        expect(find(r.root, 'op-gallery__range').dataset['hit']).toBe('1');
    });

    it('cannot be overshot or driven backwards by a caller that miscounts', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        r.gallery.update(0.016, 4);
        expect(flown(r)).toBe('100.0%');

        // Backwards is the one direction it will not go, however badly it is asked.
        r.gallery.update(0.016, -1);
        expect(flown(r)).toBe('100.0%');
    });

    it('starts from the muzzle on every show, rather than where the last one left it', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');
        r.gallery.update(0.016, 1);

        r.gallery.show('mp_depot', 'TDM');

        expect(flown(r)).toBe('0%');
        expect(find(r.root, 'op-gallery__range').dataset['hit']).toBe('0');
        expect(r.gallery.shown).toBe(0);
    });

    it('pushes the picture slowly in across its time on screen, so a still is not a freeze', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');
        expect(shot(r).style['transform']).toBe('scale(1)');

        r.gallery.update(PICTURE_SECONDS / 2, 0);
        const half = Number((shot(r).style['transform'] ?? '').replace(/[^0-9.]/g, ''));
        expect(half).toBeGreaterThan(1);
        expect(half).toBeLessThan(1.03);
    });
});

// ---------------------------------------------------------------------------- going away

describe('MapGallery: going away', () => {
    it('hides without leaving the host', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        r.gallery.hide();

        expect(r.gallery.visible).toBe(false);
        expect(r.host.children).toHaveLength(1);
    });

    it('takes its screen off the host when disposed', () => {
        const r = rig();

        r.gallery.dispose();

        expect(r.host.children).toHaveLength(0);
    });

    it('never flies the round back down the range', () => {
        // Both the work and the amount of work are discovered as the launch runs, so the
        // honest ratio can fall with nothing undone -- 58% to 51% on Crownstone. The
        // furthest it has got is what it shows (the human, 2026-12-14).
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');
        r.gallery.update(0.1, 0.6);
        expect(flown(r)).toBe('60.0%');

        r.gallery.update(0.1, 0.3);
        expect(flown(r)).toBe('60.0%');

        r.gallery.update(0.1, 0.8);
        expect(flown(r)).toBe('80.0%');

        // A new launch starts the round back at the muzzle.
        r.gallery.show('mp_foundry', 'TDM');
        r.gallery.update(0.1, 0.05);
        expect(flown(r)).toBe('5.0%');
    });
});
