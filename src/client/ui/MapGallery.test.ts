import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MapGallery, MINIMUM_PICTURES } from './MapGallery';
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

/** One whole picture: in, held, out. Kept in step with the screen's own constants. */
const PICTURE_SECONDS = 0.35 + 0.7 + 0.35;

// ---------------------------------------------------------------------------- the surface

describe('MapGallery: the surface it builds', () => {
    it('mounts one hidden screen on the host', () => {
        const r = rig();

        expect(r.host.children).toHaveLength(1);
        expect(r.root.className).toBe('op-gallery');
        expect(r.root.hidden).toBe(true);
        expect(r.gallery.visible).toBe(false);
    });

    it('is a picture, a caption and a track', () => {
        const r = rig();

        expect(r.root.children.map((c) => c.className)).toEqual([
            'op-gallery__shot',
            'op-gallery__caption',
            'op-gallery__track',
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
        r.gallery.update(0.175, 0);
        expect(opacity(r)).toBeCloseTo(0.5, 2);
        r.gallery.update(0.175, 0);
        expect(opacity(r)).toBe(1);
    });

    it('holds at full, then goes back down to black before the next one', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        r.gallery.update(0.7, 0);
        expect(opacity(r)).toBe(1);
        r.gallery.update(0.35, 0);
        expect(opacity(r)).toBe(1);
        r.gallery.update(0.175, 0);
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

        // Driven at 60 Hz, the way the render pass drives it: five whole pictures is 420
        // frames, and exact multiples of a float period are not a thing a real dt produces.
        for (let i = 0; i < 420; i++) r.gallery.update(1 / 60, 0);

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

describe('MapGallery: the bar is the readiness it was handed', () => {
    it('is the ratio, as a percentage', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        r.gallery.update(0.016, 0.42);

        expect(find(r.root, 'op-gallery__fill').style['width']).toBe('42%');
    });

    it('cannot be overfilled or driven backwards by a caller that miscounts', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');

        r.gallery.update(0.016, 4);
        expect(find(r.root, 'op-gallery__fill').style['width']).toBe('100%');

        r.gallery.update(0.016, -1);
        expect(find(r.root, 'op-gallery__fill').style['width']).toBe('0%');
    });

    it('starts empty on every show, rather than where the last one left it', () => {
        const r = rig();
        r.gallery.show('mp_foundry', 'TDM');
        r.gallery.update(0.016, 1);

        r.gallery.show('mp_depot', 'TDM');

        expect(find(r.root, 'op-gallery__fill').style['width']).toBe('0%');
        expect(r.gallery.shown).toBe(0);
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
});
