import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { viewMatrixFrom } from '../../shared/ui/ScreenProjection';
import { makeObjectiveMark, ObjectiveMarkers, type ObjectiveMark } from './ObjectiveMarkers';
import { FakeDom, type FakeElement } from './testing/dom';
import { viewport } from './Viewport';

/** The objective icons: where on the screen each one goes, and what it says there. */

const W = 1600;
const H = 900;
/** Column-major, 90 degrees tall: a metre up at a metre away is the top of the screen. */
const PROJ = [H / W, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.2, 0];
const EYE = { x: 0, y: 1.6, z: 0 };
const VIEW = viewMatrixFrom(EYE.x, EYE.y, EYE.z, 0, 0, []);

const dom = new FakeDom();

beforeEach(() => {
  dom.install();
  viewport.set(W, H);
});

afterEach(() => {
  dom.restore();
});

function mark(over: Partial<ObjectiveMark> = {}): ObjectiveMark {
  return { ...makeObjectiveMark('A'), shown: true, y: 1.6, radius: 3, ...over };
}

function draw(...marks: ObjectiveMark[]): FakeElement[] {
  const markers = new ObjectiveMarkers();
  markers.update(marks, VIEW, PROJ, EYE, 1);
  return (markers.element as unknown as FakeElement).children;
}

function positionOf(el: FakeElement): { x: number; y: number } {
  const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(el.style.transform ?? '');
  return { x: Number(m?.[1]), y: Number(m?.[2]) };
}

const partsOf = (el: FakeElement, name: string): FakeElement[] => el.children[0]!.children.filter((c) => c.tokens.has(name));
const arrowOf = (el: FakeElement): FakeElement => partsOf(el, 'hud-mark__arrow')[0]!;

describe('ObjectiveMarkers', () => {
  it('stands on a place that is on the screen, with its distance and no arrow', () => {
    const [a] = draw(mark({ z: -30, y: 11.6 }));
    const at = positionOf(a!);
    expect(at.x).toBeCloseTo(W / 2, 0);
    expect(at.y).toBeLessThan(H / 3);
    expect(at.y).toBeGreaterThan(H * 0.15);
    expect(a!.children[1]!.textContent).toBe('30m');
    expect(arrowOf(a!).style.opacity ?? '0').toBe('0');
  });

  it('waits at the edge on the right side, with an arrow, when the place is off it', () => {
    const [right, left] = draw(mark({ x: 40, z: -5 }), mark({ x: -40, z: -5 }));
    expect(positionOf(right!).x).toBeCloseTo(W - H * 0.08, 0);
    expect(positionOf(left!).x).toBeCloseTo(H * 0.08, 0);
    expect(arrowOf(right!).style.opacity).toBe('1');
  });

  it('does not mirror a place behind the player', () => {
    const [right, left] = draw(mark({ x: 20, z: 20 }), mark({ x: -20, z: 20 }));
    expect(positionOf(right!).x).toBeGreaterThan(W / 2);
    expect(positionOf(left!).x).toBeLessThan(W / 2);
  });

  it('keeps two places at the same edge apart', () => {
    const [a, b] = draw(mark({ x: 40, z: -5 }), mark({ x: 41, z: -5, label: 'B' }));
    expect(Math.abs(positionOf(a!).y - positionOf(b!).y)).toBeGreaterThan(60);
  });

  it('docks above the crosshair while the player stands in the place', () => {
    const [a] = draw(mark({ z: 1 }));
    expect(positionOf(a!)).toEqual({ x: W / 2, y: H * 0.3 });
    expect(arrowOf(a!).style.opacity ?? '0').toBe('0');
  });

  it('fills both side stripes together, in the colour of whoever is doing it', () => {
    const [a] = draw(mark({ z: -30, y: 11.6, progress: 0.25, tone: 'hostile', fillTone: 'friendly' }));
    expect(a!.className).toContain('is-hostile');
    expect(a!.className).toContain('fill-friendly');
    const fills = partsOf(a!, 'hud-mark__fill');
    expect(fills.map((f) => f.style.strokeDashoffset)).toEqual(['0.75', '0.75']);
  });

  it('takes an icon down when its place stops being marked, and forgets them all on a reset', () => {
    const markers = new ObjectiveMarkers();
    const m = mark({ z: -30 });
    markers.update([m], VIEW, PROJ, EYE, 1);
    m.shown = false;
    markers.update([m], VIEW, PROJ, EYE, 1);
    const root = markers.element as unknown as FakeElement;
    expect(root.children[0]!.className).toBe('hud-mark');
    markers.reset();
    expect(root.children).toHaveLength(0);
  });
});
