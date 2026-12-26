import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { CharacterAnimationId } from './CharacterCatalog';
import { hipsAt, partOfBone, poseClipSource, quaternionToTurn, readPoseClip, turnAt, type PoseClip } from './PoseClip';
import { PoseLayer } from './PoseLayer';

const FOLDER = new URL('./poses/', import.meta.url);

function clip(over: Partial<PoseClip> = {}): PoseClip {
  return {
    name: 'test', note: '', start: 'idleWeaponReady', covers: 'upper', hand: 'weapon', loop: false, seconds: 1,
    frames: [
      { at: 0, ease: 'linear', turns: {} },
      { at: 0.5, ease: 'linear', turns: { RightArm: [40, 0, 0] } },
    ],
    ...over,
  };
}

const armAt = (c: PoseClip, time: number): number => quaternionToTurn(turnAt(c, 'RightArm', time, new THREE.Quaternion()))[0];

describe('a pose clip', () => {
  it('fills in between two frames and rests on the last', () => {
    expect(armAt(clip(), 0)).toBeCloseTo(0, 1);
    expect(armAt(clip(), 0.25)).toBeCloseTo(20, 1);
    expect(armAt(clip(), 0.5)).toBeCloseTo(40, 1);
    expect(armAt(clip(), 0.9)).toBeCloseTo(40, 1);
  });

  it('goes back to its first frame when it loops', () => {
    expect(armAt(clip({ loop: true }), 0.75)).toBeCloseTo(20, 1);
  });

  it('moves the hips the same way', () => {
    const c = clip({ covers: 'whole' });
    c.frames[1]!.hips = [0, -30, 0];
    expect(hipsAt(c, 0.25, new THREE.Vector3()).y).toBeCloseTo(-15, 6);
  });

  it('closes a hand from any of its finger bones', () => {
    expect(partOfBone('RightHandIndex2')).toBe('RightFingers');
    expect(partOfBone('LeftHand')).toBe('LeftHand');
    expect(partOfBone('RightHandThumb1')).toBeNull();
  });

  it('says what is wrong with a file', () => {
    expect(() => readPoseClip(clip({ name: '../x' }))).toThrow('name');
    expect(() => readPoseClip(clip({ frames: [] }))).toThrow('first frame');
    const turns = { Tail: [0, 0, 0] } as unknown as PoseClip['frames'][0]['turns'];
    expect(() => readPoseClip(clip({ frames: [{ at: 0, ease: 'smooth', turns }] }))).toThrow('Tail');
  });

  it('is written with one turn to a line, and reads back as it was', () => {
    const text = poseClipSource(clip());
    expect(text).toContain('"RightArm": [40, 0, 0]');
    expect(readPoseClip(JSON.parse(text))).toEqual(clip());
  });
});

describe('the clips in poses/', () => {
  for (const file of readdirSync(fileURLToPath(FOLDER)).filter((f) => f.endsWith('.json'))) {
    it(`${file} is sound and named after itself`, () => {
      const read = readPoseClip(JSON.parse(readFileSync(new URL(file, FOLDER), 'utf8')));
      expect(`${read.name}.json`).toBe(file);
    });
  }
});

describe('PoseLayer', () => {
  const still = (name: string, q: THREE.Quaternion): THREE.QuaternionKeyframeTrack =>
    new THREE.QuaternionKeyframeTrack(`${name}.quaternion`, [0], q.toArray());

  function rig(): { layer: PoseLayer; arm: THREE.Bone; leg: THREE.Bone } {
    const root = new THREE.Group();
    const [arm, leg] = [new THREE.Bone(), new THREE.Bone()];
    arm.name = 'mixamorigRightArm';
    leg.name = 'mixamorigRightUpLeg';
    root.add(arm, leg);
    const identity = new THREE.Quaternion();
    const library = new Map<CharacterAnimationId, readonly THREE.AnimationClip[]>([
      ['idleWeaponReady', [new THREE.AnimationClip('idle', 1, [still(arm.name, identity), still(leg.name, identity)])]],
    ]);
    return { layer: new PoseLayer(root, library), arm, leg };
  }

  it('leaves the legs to the mixer unless the clip covers the whole body', () => {
    const { layer, arm, leg } = rig();
    leg.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), 1);
    const before = leg.quaternion.clone();
    layer.pose(clip(), 0.5);
    expect(quaternionToTurn(arm.quaternion)[0]).toBeCloseTo(40, 1);
    expect(leg.quaternion.equals(before)).toBe(true);
    layer.pose(clip({ covers: 'whole' }), 0.5);
    expect(quaternionToTurn(leg.quaternion)[0]).toBeCloseTo(0, 1);
  });

  it('fits the clip to the seconds asked for, and gives the body back by itself', () => {
    const { layer } = rig();
    layer.play(clip(), 0.5);
    layer.step(0.25);
    expect(layer.progress).toBeCloseTo(0.5, 6);
    layer.step(0.25);
    expect(layer.playing).toBeNull();
    layer.step(1);
    expect(layer.progress).toBe(0);
  });

  it('plays a loop until it is told to stop', () => {
    const { layer } = rig();
    layer.play(clip({ loop: true }));
    for (let i = 0; i < 50; i++) layer.step(0.1);
    expect(layer.playing).not.toBeNull();
    layer.release();
    expect(layer.playing).toBeNull();
  });
});
