import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { ALL_WEAPONS } from '../../shared/weapons/WeaponDefs';
import { GltfCharacterAssetRepository, type CharacterAssetBundle } from '../characters/CharacterAssetRepository';
import { BOT_CHARACTER_IDS, characterDefinition, type CharacterAnimationId, type CharacterId } from '../characters/CharacterCatalog';
import { CharacterSkin } from '../characters/CharacterSkin';
import {
  BONE_PREFIX,
  coversBone,
  poseClipSource,
  quaternionToTurn,
  readPoseClip,
  turnAt,
  turnToQuaternion,
  type PoseClip,
  type PoseEase,
  type PoseFrame,
  type PosePart,
  type Turn,
} from '../characters/PoseClip';
import { firstFrame, PoseLayer } from '../characters/PoseLayer';
import { WeaponAssetService } from '../weapons/WeaponAssetService';
import { buildHeldWeapon, heldWeaponMaterial } from '../weapons/WeaponMesh';

/**
 * The body animator (2026-12-26): a dev page for making a character's animations by hand.
 *
 * Asked for by the human: pose the body, save frames on a timeline, and let the computer fill
 * between them. The body, the weapon in its hand and the filling-in are the match's own code
 * (`CharacterSkin`, `PoseLayer`), so what plays here is what a match draws. A clip is saved to
 * `src/client/characters/poses/<name>.json` by the dev server (`poseFiles` in `vite.config.ts`),
 * and that file can be edited in a text editor just as well.
 *
 * The first-person hands have a page of their own, `handTuner.ts`.
 *
 * Its words are Hebrew because the person using it reads Hebrew; nothing here ships.
 */

const PART_LABELS: Readonly<Record<PosePart, string>> = {
  Hips: 'אגן', Spine: 'גב תחתון', Spine1: 'גב אמצעי', Spine2: 'חזה', Neck: 'צוואר', Head: 'ראש',
  RightShoulder: 'כתף ימין', RightArm: 'זרוע ימין', RightForeArm: 'אמה ימין', RightHand: 'כף יד ימין', RightFingers: 'אצבעות ימין',
  LeftShoulder: 'כתף שמאל', LeftArm: 'זרוע שמאל', LeftForeArm: 'אמה שמאל', LeftHand: 'כף יד שמאל', LeftFingers: 'אצבעות שמאל',
  RightUpLeg: 'ירך ימין', RightLeg: 'שוק ימין', RightFoot: 'כף רגל ימין',
  LeftUpLeg: 'ירך שמאל', LeftLeg: 'שוק שמאל', LeftFoot: 'כף רגל שמאל',
};
const EASE_LABELS: Readonly<Record<PoseEase, string>> = {
  smooth: 'רך', linear: 'קבוע', speedUp: 'מאיץ', slowDown: 'מאט', hold: 'קפיצה',
};
/** Parts that can be dragged to a place, and the two bones that follow. */
const LIMBS: Partial<Record<PosePart, readonly [PosePart, PosePart]>> = {
  RightHand: ['RightForeArm', 'RightArm'],
  LeftHand: ['LeftForeArm', 'LeftArm'],
  RightFoot: ['RightLeg', 'RightUpLeg'],
  LeftFoot: ['LeftLeg', 'LeftUpLeg'],
};
const STARTS: Readonly<Record<string, string>> = {
  idleWeaponReady: 'עומד עם רובה', idleWeaponReadyPistol: 'עומד עם אקדח', crouchIdleAiming: 'כורע עם רובה',
  crouchIdleAimingPistol: 'כורע עם אקדח', idleRelaxed: 'עומד רגוע',
};
const LEGS: Readonly<Record<string, string>> = {
  '': 'עומד במקום', walkWeaponReady: 'הולך', runRelaxed: 'רץ', crouchIdleAiming: 'כורע', crouchWalkAiming: 'הולך כפוף',
};

const byId = (id: string): HTMLElement => {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`body animator: no #${id}`);
  return node;
};
const [panel, view, line, status] = [byId('panel'), byId('view'), byId('line'), byId('status')];

// ------------------------------------------------------------------ the scene

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
view.prepend(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1b1f26);
scene.add(new THREE.HemisphereLight(0xcfdcf0, 0x3a3f48, 2), new THREE.GridHelper(6, 12, 0x4a5462, 0x2c323b));
const sun = new THREE.DirectionalLight(0xffffff, 2.6);
sun.position.set(-2, 4, -3);
scene.add(sun);
const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 50);
camera.position.set(-1.9, 1.7, -2.7);
const orbit = new OrbitControls(camera, renderer.domElement);
orbit.target.set(0, 1, 0);
/** The gizmo turns or moves this, and the bone follows: a bone's own parents are scaled. */
const handle = new THREE.Object3D();
scene.add(handle);
const gizmo = new TransformControls(camera, renderer.domElement);
gizmo.setSpace('local');
gizmo.setSize(0.75);
scene.add(gizmo.getHelper());
const dotGeometry = new THREE.SphereGeometry(0.018, 12, 8);
const dots = new Map<PosePart, THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>>();

// ------------------------------------------------------------------ what is being edited

const repository = new GltfCharacterAssetRepository();
const weapons = new WeaponAssetService();

interface Body {
  readonly assets: CharacterAssetBundle;
  readonly skin: CharacterSkin;
  readonly layer: PoseLayer;
  readonly mixer: THREE.AnimationMixer;
}
let body: Body | null = null;
let saved: PoseClip[] = [];
let clip: PoseClip = blank('newMove');
let frameIndex = 0;
let part: PosePart = 'RightHand';
let tool: 'rotate' | 'translate' = 'translate';
let time = 0;
let playing = false;
let speed = 1;
let legs = '';
let skinId: CharacterId = 'echo';
let weaponId = 'ar_carbine';
let copied: PoseFrame | null = null;
let dirty = false;
const undo: string[] = [];
const redo: string[] = [];

function blank(name: string): PoseClip {
  return {
    name, note: '', start: 'idleWeaponReady', covers: 'upper', hand: 'weapon', loop: false, seconds: 1,
    frames: [{ at: 0, ease: 'smooth', turns: {} }],
  };
}

const frame = (): PoseFrame => clip.frames[frameIndex] as PoseFrame;
const boneOf = (p: PosePart): THREE.Object3D | null =>
  body?.skin.root.getObjectByName(`${BONE_PREFIX}${p === 'RightFingers' ? 'RightHandMiddle1' : p === 'LeftFingers' ? 'LeftHandMiddle1' : p}`) ?? null;

/** Call before a change, so it can be taken back. */
function remember(): void {
  undo.push(JSON.stringify(clip));
  if (undo.length > 200) undo.shift();
  redo.length = 0;
  dirty = true;
}

function travel(from: string[], to: string[]): void {
  const state = from.pop();
  if (state === undefined) return;
  to.push(JSON.stringify(clip));
  clip = JSON.parse(state) as PoseClip;
  dirty = true;
  goTo(Math.min(frameIndex, clip.frames.length - 1));
}

function say(text: string): void {
  status.textContent = text;
}

// ------------------------------------------------------------------ the body

async function loadBody(): Promise<void> {
  say('טוען דמות…');
  const assets = await repository.preload(characterDefinition(skinId));
  body?.skin.dispose();
  body?.skin.root.removeFromParent();
  const rig = assets.definition.rig;
  const skin = new CharacterSkin(cloneSkeleton(assets.skinTemplate), rig);
  scene.add(skin.root);
  body = {
    assets, skin,
    layer: new PoseLayer(skin.root, assets.clips, rig.animationTranslationScale ?? 1),
    mixer: new THREE.AnimationMixer(skin.root),
  };
  await loadHands();
  say('');
  goTo(frameIndex);
}

async function loadHands(): Promise<void> {
  await Promise.all([weapons.preloadLod(weaponId).catch(() => undefined), weapons.preloadKnife().catch(() => undefined)]);
  const lod = weapons.lod(weaponId);
  const built = buildHeldWeapon(weaponId);
  body?.skin.setWeapon({
    weaponId, weaponClass: null, geometry: built.geometry, material: heldWeaponMaterial(1), template: lod?.scene ?? null,
    gripAnchor: lod?.gripAnchor ?? built.gripAnchor,
    supportAnchor: lod?.supportAnchor ?? built.supportAnchor,
    muzzleAnchor: lod?.muzzleAnchor ?? built.muzzleAnchor,
  });
  body?.skin.setKnife(weapons.knife());
}

/** Pose the body at the playhead, exactly as a match would. */
function poseBody(dt: number): void {
  if (body === null) return;
  const under = clip.covers === 'upper' && playing && legs !== '' ? (legs as CharacterAnimationId) : null;
  body.mixer.stopAllAction();
  if (under !== null) {
    const source = body.assets.clips.get(under)?.[0];
    if (source !== undefined) {
      const action = body.mixer.clipAction(source).play();
      legTime += dt;
      action.time = legTime % source.duration;
      body.mixer.update(0);
    }
  } else {
    for (const { bone, rotation } of body.layer.startingPose(clip.start)?.bones ?? []) bone.quaternion.copy(rotation);
    const start = body.layer.startingPose(clip.start);
    start?.hips?.position.copy(start.hipsPosition);
  }
  body.layer.pose(clip, time, 1, under === 'crouchIdleAiming' || under === 'crouchWalkAiming' ? 'crouchIdleAiming' : clip.start);
  body.skin.setHolding(clip.hand);
  body.skin.root.updateWorldMatrix(true, true);
}
let legTime = 0;

// ------------------------------------------------------------------ turning and dragging

const q1 = new THREE.Quaternion();
const q2 = new THREE.Quaternion();
const v1 = new THREE.Vector3();
const v2 = new THREE.Vector3();
const v3 = new THREE.Vector3();

/** Read a bone's rotation back as a turn from the starting pose, and put it in the frame. */
function record(p: PosePart): void {
  const bone = boneOf(p);
  const from = body?.layer.startingPose(clip.start)?.bones.find((b) => b.bone === bone);
  if (bone === null || from === undefined) return;
  setTurn(p, quaternionToTurn(q1.copy(from.rotation).invert().multiply(bone.quaternion)));
}

function setTurn(p: PosePart, turn: Turn): void {
  if (turn.every((n) => Math.abs(n) < 0.05)) delete frame().turns[p];
  else frame().turns[p] = turn;
}

/** Turn one bone so that `end` comes round toward `target`. Both in the world. */
function swing(bone: THREE.Object3D, end: THREE.Object3D, target: THREE.Vector3): void {
  bone.getWorldPosition(v1);
  end.getWorldPosition(v2).sub(v1).normalize();
  v3.copy(target).sub(v1).normalize();
  q1.setFromUnitVectors(v2, v3);
  worldTurn(bone, q1.multiply(bone.getWorldQuaternion(q2)));
}

/** Give a bone this rotation in the world. */
function worldTurn(bone: THREE.Object3D, world: THREE.Quaternion): void {
  const parent = bone.parent as THREE.Object3D;
  bone.quaternion.copy(parent.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(world));
  bone.updateWorldMatrix(false, true);
}

/** The hand to the handle, with the elbow finding its own place and the hand facing as it did. */
function reach(limb: readonly [PosePart, PosePart]): void {
  const target = handle.position;
  const [end, near, far] = [boneOf(part), boneOf(limb[0]), boneOf(limb[1])];
  if (end === null || near === null || far === null) return;
  const facing = end.getWorldQuaternion(new THREE.Quaternion());
  for (let i = 0; i < 24; i++) {
    swing(near, end, target);
    swing(far, end, target);
  }
  worldTurn(end, facing);
  for (const p of [part, ...limb]) record(p);
}

let dragging = false;
gizmo.addEventListener('dragging-changed', (event) => {
  dragging = event.value === true;
  orbit.enabled = !dragging;
  if (dragging) remember();
  else drawPanel();
});
gizmo.addEventListener('objectChange', () => {
  if (!dragging || body === null) return;
  const bone = boneOf(part);
  if (bone === null) return;
  const limb = LIMBS[part];
  if (tool === 'translate' && limb !== undefined) {
    reach(limb);
  } else if (tool === 'translate' && part === 'Hips') {
    const start = body.layer.startingPose(clip.start);
    if (start === null) return;
    bone.parent!.worldToLocal(v1.copy(handle.position)).sub(start.hipsPosition).divideScalar(body.assets.definition.rig.animationTranslationScale ?? 1);
    frame().hips = [round(v1.x), round(v1.y), round(v1.z)];
  } else {
    worldTurn(bone, handle.quaternion);
    if (part === 'RightFingers' || part === 'LeftFingers') recordFingers();
    else record(part);
  }
  poseBody(0);
});

/** Four fingers turn as one, so it is the middle one's first joint that is read. */
function recordFingers(): void {
  const bone = boneOf(part);
  const from = body?.layer.startingPose(clip.start)?.bones.find((b) => b.bone === bone);
  if (bone !== null && from !== undefined) setTurn(part, quaternionToTurn(q1.copy(from.rotation).invert().multiply(bone.quaternion)));
}

const round = (n: number): number => Math.round(n * 10) / 10;

/** Where the gizmo stands: on the part, turned as it is. */
function placeHandle(): void {
  const bone = boneOf(part);
  const editable = bone !== null && !playing && Math.abs(time - frame().at) < 1e-4 && canPose(part);
  if (!editable) {
    gizmo.detach();
    return;
  }
  const canMove = LIMBS[part] !== undefined || (part === 'Hips' && clip.covers === 'whole');
  gizmo.setMode(tool === 'translate' && canMove ? 'translate' : 'rotate');
  gizmo.setSpace(gizmo.mode === 'translate' ? 'world' : 'local');
  if (!dragging) {
    bone.getWorldPosition(handle.position);
    bone.getWorldQuaternion(handle.quaternion);
  }
  if (gizmo.object !== handle) gizmo.attach(handle);
}

const canPose = (p: PosePart): boolean => clip.covers === 'whole' || (p !== 'Hips' && !/Leg|Foot/.test(p));

function placeDots(): void {
  for (const p of Object.keys(PART_LABELS) as PosePart[]) {
    let dot = dots.get(p);
    if (dot === undefined) {
      dot = new THREE.Mesh(dotGeometry, new THREE.MeshBasicMaterial({ depthTest: false, transparent: true, toneMapped: false }));
      dot.renderOrder = 5;
      dots.set(p, dot);
      scene.add(dot);
    }
    const bone = boneOf(p);
    dot.visible = bone !== null && !playing && canPose(p);
    bone?.getWorldPosition(dot.position);
    dot.material.color.set(p === part ? 0x5fc3ff : frame().turns[p] !== undefined ? 0xffc35f : 0xffffff);
    dot.material.opacity = p === part ? 1 : 0.65;
  }
}

const ray = new THREE.Raycaster();
let pressed: { x: number; y: number } | null = null;
renderer.domElement.addEventListener('pointerdown', (e) => {
  pressed = gizmo.axis === null ? { x: e.clientX, y: e.clientY } : null;
});
renderer.domElement.addEventListener('pointerup', (e) => {
  if (pressed === null || Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) > 4) return;
  const box = renderer.domElement.getBoundingClientRect();
  const at = new THREE.Vector2(((e.clientX - box.left) / box.width) * 2 - 1, 1 - ((e.clientY - box.top) / box.height) * 2);
  let best: PosePart | null = null;
  let nearest = 0.05;
  ray.setFromCamera(at, camera);
  for (const [p, dot] of dots) {
    if (!dot.visible) continue;
    const away = ray.ray.distanceToPoint(dot.position);
    if (away < nearest) [nearest, best] = [away, p];
  }
  if (best !== null) choosePart(best);
});

function choosePart(p: PosePart): void {
  part = p;
  drawPanel();
}

// ------------------------------------------------------------------ frames

function goTo(index: number): void {
  frameIndex = Math.max(0, Math.min(clip.frames.length - 1, index));
  time = frame().at;
  playing = false;
  draw();
}

/** A frame at the playhead that looks like what is there now, so adding one changes nothing. */
function addFrame(): void {
  const at = Math.round(time * 100) / 100;
  if (clip.frames.some((f) => Math.abs(f.at - at) < 0.005)) {
    say('כבר יש פריים בנקודה הזאת. תזיז את הסמן ותנסה שוב.');
    return;
  }
  remember();
  const turns: PoseFrame['turns'] = {};
  for (const p of Object.keys(PART_LABELS) as PosePart[]) {
    const turn = quaternionToTurn(turnAt(clip, p, at, q1));
    if (turn.some((n) => n !== 0)) turns[p] = turn;
  }
  const before = clip.frames.filter((f) => f.at < at).at(-1);
  const added: PoseFrame = { at, ease: 'smooth', turns };
  if (before?.hips !== undefined) added.hips = before.hips;
  clip.frames.push(added);
  clip.frames.sort((a, b) => a.at - b.at);
  goTo(clip.frames.indexOf(added));
}

function removeFrame(): void {
  if (frameIndex === 0) return;
  remember();
  clip.frames.splice(frameIndex, 1);
  goTo(frameIndex - 1);
}

/** Left for right: the pose seen in a mirror. The rig is symmetrical about its own X. */
function mirrorFrame(): void {
  remember();
  const flipped: PoseFrame['turns'] = {};
  for (const [p, turn] of Object.entries(frame().turns) as [PosePart, Turn][]) {
    const other = p.startsWith('Right') ? p.replace('Right', 'Left') : p.startsWith('Left') ? p.replace('Left', 'Right') : p;
    flipped[other as PosePart] = [turn[0], -turn[1], -turn[2]];
  }
  frame().turns = flipped;
  draw();
}

/** Bring a library animation in as frames, to be changed. */
function importLibrary(id: CharacterAnimationId, count: number): void {
  const source = body?.assets.clips.get(id)?.[0];
  const start = body?.layer.startingPose(clip.start);
  if (body === null || source === undefined || start === null || start === undefined) return;
  remember();
  clip.seconds = Math.round(source.duration * 100) / 100;
  clip.frames = [];
  for (let i = 0; i < count; i++) {
    const at = Math.round((clip.seconds * i * 100) / (count - 1)) / 100;
    const pose = firstFrame(body.skin.root, source, Math.min(at, source.duration));
    const turns: PoseFrame['turns'] = {};
    for (const b of pose.bones) {
      if (b.part === null || !coversBone(clip.covers, b.name)) continue;
      // One finger joint stands for all of them; see `recordFingers`.
      if (b.part.endsWith('Fingers') && !b.name.endsWith('Middle1')) continue;
      const from = start.bones.find((s) => s.bone === b.bone);
      if (from === undefined) continue;
      const turn = quaternionToTurn(q1.copy(from.rotation).invert().multiply(b.rotation));
      if (turn.some((n) => Math.abs(n) > 0.5)) turns[b.part] = turn;
    }
    const added: PoseFrame = { at, ease: 'linear', turns };
    if (clip.covers === 'whole') {
      v1.copy(pose.hipsPosition).sub(start.hipsPosition).divideScalar(body.assets.definition.rig.animationTranslationScale ?? 1);
      added.hips = [round(v1.x), round(v1.y), round(v1.z)];
    }
    clip.frames.push(added);
  }
  goTo(0);
}

// ------------------------------------------------------------------ files

async function save(): Promise<void> {
  try {
    readPoseClip(clip);
    const reply = await fetch(`/__poses/${clip.name}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: poseClipSource(clip),
    });
    if (!reply.ok) throw new Error(((await reply.json()) as { error: string }).error);
    saved = [...saved.filter((c) => c.name !== clip.name), structuredClone(clip)].sort((a, b) => a.name.localeCompare(b.name));
    dirty = false;
    drawPanel();
    say(`נשמר: ${clip.name}`);
  } catch (error) {
    say(`לא נשמר. ${error instanceof Error ? error.message : String(error)}`);
  }
}

function open(next: PoseClip): void {
  if (dirty && !window.confirm('יש שינויים שלא נשמרו. להמשיך בלי לשמור?')) {
    drawPanel();
    return;
  }
  clip = structuredClone(next);
  undo.length = redo.length = 0;
  dirty = false;
  goTo(0);
}

// ------------------------------------------------------------------ the panel

function make<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function button(text: string, act: () => void, on = false, disabled = false): HTMLButtonElement {
  const node = make('button', text, on ? 'on' : '');
  node.disabled = disabled;
  node.addEventListener('click', act);
  return node;
}

function bar(...nodes: Node[]): HTMLElement {
  const node = make('div', '', 'bar');
  node.append(...nodes);
  return node;
}

function field(label: string, control: HTMLElement): HTMLElement {
  const node = make('label', '', 'field');
  node.append(make('span', label), control);
  return node;
}

function menu(options: Readonly<Record<string, string>>, value: string, pick: (value: string) => void): HTMLSelectElement {
  const node = make('select');
  for (const [key, text] of Object.entries(options)) node.append(new Option(text, key, false, key === value));
  node.addEventListener('change', () => pick(node.value));
  return node;
}

function entry(value: string, commit: (value: string) => void, type = 'text', step = ''): HTMLInputElement {
  const node = make('input');
  node.type = type;
  node.value = value;
  if (step !== '') node.step = step;
  node.addEventListener('change', () => commit(node.value));
  return node;
}

function edit(change: () => void): void {
  remember();
  change();
  draw();
}

function drawPanel(): void {
  const names = Object.fromEntries(saved.map((c) => [c.name, c.name]));
  const known = names[clip.name] !== undefined;
  const nodes: Node[] = [
    make('h1', 'אנימציות גוף'),
    field('אנימציה', menu({ ...(known ? {} : { [clip.name]: `${clip.name} (חדשה)` }), ...names }, clip.name, (name) => {
      const next = saved.find((c) => c.name === name);
      if (next !== undefined) open(next);
    })),
    bar(
      button(dirty ? 'שמור •' : 'שמור', () => void save()),
      button('חדשה', () => {
        const name = window.prompt('שם באנגלית, בלי רווחים', 'newMove');
        if (name !== null && name !== '') open(blank(name));
      }),
      button('שכפל', () => {
        const name = window.prompt('שם לעותק, באנגלית', `${clip.name}2`);
        if (name !== null && name !== '') edit(() => { clip.name = name; });
      }),
      button('↶', () => travel(undo, redo), false, undo.length === 0),
      button('↷', () => travel(redo, undo), false, redo.length === 0),
    ),
    field('דמות', menu(Object.fromEntries(BOT_CHARACTER_IDS.map((id) => [id, characterDefinition(id).name])), skinId, (id) => {
      skinId = id as CharacterId;
      void loadBody();
    })),
    field('נשק', menu(Object.fromEntries(ALL_WEAPONS.map((w) => [w.id, w.name])), weaponId, (id) => {
      weaponId = id;
      void loadHands();
    })),
    field('ביד ימין', menu({ weapon: 'הנשק', knife: 'סכין', empty: 'ריקה' }, clip.hand, (v) => edit(() => { clip.hand = v as PoseClip['hand']; }))),
    field('תנוחת בסיס', menu(STARTS, clip.start, (v) => edit(() => { clip.start = v as CharacterAnimationId; }))),
    field('מה זז', menu({ upper: 'גב, ראש וידיים', whole: 'כל הגוף' }, clip.covers, (v) => edit(() => { clip.covers = v as PoseClip['covers']; }))),
    field('הערה', entry(clip.note, (v) => edit(() => { clip.note = v; }))),
    make('h2', 'איבר'),
    field('נבחר', menu(Object.fromEntries((Object.keys(PART_LABELS) as PosePart[]).filter(canPose).map((p) => [p, PART_LABELS[p]])), part, (v) => choosePart(v as PosePart))),
    bar(
      button('סובב', () => { tool = 'rotate'; drawPanel(); }, tool === 'rotate'),
      button('גרור למקום', () => { tool = 'translate'; drawPanel(); }, tool === 'translate'),
      button('אפס איבר', () => edit(() => { delete frame().turns[part]; })),
    ),
    make('div', 'לוחצים על נקודה בגוף ומושכים. "גרור למקום" עובד על כפות ידיים ורגליים, והמרפק או הברך מסתדרים לבד.', 'small'),
    ...turnRows(),
    make('h2', 'פריים'),
    bar(
      button('העתק', () => { copied = structuredClone(frame()); drawPanel(); }),
      button('הדבק', () => edit(() => {
        frame().turns = structuredClone(copied?.turns ?? {});
        if (copied?.hips !== undefined) frame().hips = copied.hips;
      }), false, copied === null),
      button('מראה', mirrorFrame),
      button('אפס הכול', () => edit(() => { frame().turns = {}; delete frame().hips; })),
    ),
    make('h2', 'להתחיל מאנימציה קיימת'),
    libraryRow(),
  ];
  panel.replaceChildren(...nodes);
}

/** The sliders change the chosen frame, so that is the one to be looking at. */
function toFrame(): void {
  playing = false;
  time = frame().at;
}

function turnRows(): Node[] {
  const now = frame().turns[part] ?? [0, 0, 0];
  return ['X', 'Y', 'Z'].map((axis, i) => {
    const row = make('div', '', 'turn');
    const slider = make('input');
    slider.type = 'range';
    slider.min = '-180';
    slider.max = '180';
    slider.step = '1';
    slider.value = String(now[i]);
    const write = (value: number): void => {
      const turn: [number, number, number] = [...(frame().turns[part] ?? [0, 0, 0])] as [number, number, number];
      turn[i] = Number.isFinite(value) ? value : 0;
      setTurn(part, turn);
    };
    const number = entry(String(now[i]), (v) => edit(() => { toFrame(); write(Number(v)); }), 'number', '1');
    slider.addEventListener('pointerdown', () => {
      toFrame();
      remember();
    });
    slider.addEventListener('input', () => {
      write(Number(slider.value));
      number.value = slider.value;
    });
    slider.addEventListener('change', drawPanel);
    row.append(make('span', axis), slider, number);
    return row;
  });
}

let libraryPick: CharacterAnimationId = 'reloadStand';
let libraryCount = 6;
function libraryRow(): HTMLElement {
  const ids = Object.fromEntries([...(body?.assets.clips.keys() ?? [])].map((id) => [id, id]));
  const count = entry(String(libraryCount), (v) => { libraryCount = Math.max(2, Math.min(40, Number(v) || 6)); }, 'number', '1');
  count.style.width = '64px';
  return bar(
    menu(ids, libraryPick, (v) => { libraryPick = v as CharacterAnimationId; }),
    count,
    button('הבא כפריימים', () => importLibrary(libraryPick, libraryCount)),
  );
}

// ------------------------------------------------------------------ the timeline

const track = make('div');
track.id = 'track';
const head = make('div');
head.id = 'head';
const clock = make('span', '', 'small');
const playButton = button('▶ נגן', togglePlay);

function togglePlay(): void {
  playing = !playing;
  if (playing && time >= clip.seconds - 1e-3) time = 0;
  legTime = 0;
  drawLine();
}

function drawLine(): void {
  playButton.textContent = playing ? '⏸ עצור' : '▶ נגן';
  line.replaceChildren(
    bar(
      playButton,
      button('+ פריים כאן', addFrame),
      button('מחק פריים', removeFrame, false, frameIndex === 0),
      field('מהירות', menu({ '1': 'רגיל', '0.5': 'חצי', '0.25': 'רבע', '0.1': 'עשירית' }, String(speed), (v) => { speed = Number(v); })),
      field('הרגליים', menu(LEGS, legs, (v) => { legs = v; })),
      field('אורך (שניות)', entry(String(clip.seconds), (v) => edit(() => stretch(Number(v))), 'number', '0.05')),
      field('מעבר לבא', menu(EASE_LABELS, frame().ease, (v) => edit(() => { frame().ease = v as PoseEase; }))),
      button(clip.loop ? 'חוזר בלולאה' : 'פעם אחת', () => edit(() => { clip.loop = !clip.loop; }), clip.loop),
      clock,
    ),
    track,
  );
  track.replaceChildren(head, ...clip.frames.map(key));
}

/** A new length moves every frame with it, so the rhythm is kept. */
function stretch(seconds: number): void {
  if (!(seconds > 0 && seconds <= 30)) return;
  const by = seconds / clip.seconds;
  for (const f of clip.frames) f.at = Math.min(seconds, Math.round(f.at * by * 1000) / 1000);
  clip.seconds = seconds;
}

const timeAt = (e: PointerEvent): number => {
  const box = track.getBoundingClientRect();
  return Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)) * clip.seconds;
};

function key(f: PoseFrame, index: number): HTMLElement {
  const node = make('div', '', index === frameIndex ? 'key on' : 'key');
  node.style.left = `${(f.at / clip.seconds) * 100}%`;
  node.title = `${f.at.toFixed(2)}`;
  node.addEventListener('pointerdown', (down) => {
    down.stopPropagation();
    goTo(index);
    if (index === 0) return;
    let moved = false;
    const low = (clip.frames[index - 1] as PoseFrame).at + 0.01;
    const high = clip.frames[index + 1] === undefined ? clip.seconds : (clip.frames[index + 1] as PoseFrame).at - 0.01;
    const move = (e: PointerEvent): void => {
      if (!moved && Math.abs(e.clientX - down.clientX) < 3) return;
      if (!moved) remember();
      moved = true;
      f.at = Math.round(Math.max(low, Math.min(high, timeAt(e))) * 100) / 100;
      time = f.at;
      drawLine();
    };
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      draw();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  return node;
}

track.addEventListener('pointerdown', (e) => {
  playing = false;
  time = timeAt(e);
  track.setPointerCapture(e.pointerId);
  drawLine();
});
track.addEventListener('pointermove', (e) => {
  if (track.hasPointerCapture(e.pointerId)) time = timeAt(e);
});

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
  if (e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  } else if (e.ctrlKey && e.code === 'KeyZ') {
    if (e.shiftKey) travel(redo, undo);
    else travel(undo, redo);
  } else if (e.ctrlKey && e.code === 'KeyS') {
    e.preventDefault();
    void save();
  } else if (e.code === 'ArrowLeft') goTo(frameIndex - 1);
  else if (e.code === 'ArrowRight') goTo(frameIndex + 1);
  else if (e.code === 'Delete') removeFrame();
});
window.addEventListener('beforeunload', (e) => {
  if (dirty) e.preventDefault();
});

function draw(): void {
  drawPanel();
  drawLine();
}

// ------------------------------------------------------------------ running

let lastTick = performance.now();
let width = 0;
let height = 0;
function tick(now: number): void {
  const dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  if (playing) {
    time += dt * speed;
    if (time >= clip.seconds) time = clip.loop ? time % clip.seconds : Math.min(time, clip.seconds + 0.4);
    if (!clip.loop && time >= clip.seconds + 0.4) time = 0;
  }
  if (view.clientWidth !== width || view.clientHeight !== height) {
    width = view.clientWidth;
    height = view.clientHeight;
    renderer.setSize(width, height);
    camera.aspect = width / Math.max(1, height);
    camera.updateProjectionMatrix();
  }
  poseBody(dt * speed);
  placeHandle();
  placeDots();
  head.style.left = `${(Math.min(time, clip.seconds) / clip.seconds) * 100}%`;
  clock.textContent = `${Math.min(time, clip.seconds).toFixed(2)} / ${clip.seconds.toFixed(2)} שניות`;
  orbit.update();
  renderer.render(scene, camera);
  requestAnimationFrame(tick);
}

const files = (await (await fetch('/__poses')).json()) as unknown[];
saved = files.map(readPoseClip).sort((a, b) => a.name.localeCompare(b.name));
const wanted = new URLSearchParams(window.location.search).get('clip');
const first = saved.find((c) => c.name === wanted) ?? saved[0];
if (first !== undefined) clip = structuredClone(first);
draw();
await loadBody();
requestAnimationFrame(tick);

declare global {
  interface Window {
    /** For a script driving the page: open a clip, put the playhead somewhere, look at the body. */
    __animator?: {
      open: (raw: unknown) => void;
      at: (seconds: number) => void;
      look: (from: Turn, at: Turn) => void;
      clip: () => PoseClip;
      importLibrary: typeof importLibrary;
      /** In the frame the playhead is on: turn a part, or put a hand or a foot at a place in the room. */
      turn: (part: PosePart, turn: Turn) => void;
      reach: (part: PosePart, to: Turn) => void;
      /** Turn a part about the room's own axes, from where it is. */
      spin: (part: PosePart, turn: Turn) => void;
      frame: (index: number) => void;
    };
  }
}
window.__animator = {
  open: (raw) => {
    dirty = false;
    open(readPoseClip(raw));
  },
  at: (seconds) => {
    playing = false;
    time = seconds;
    poseBody(0);
  },
  look: (from, at) => {
    camera.position.set(...from);
    orbit.target.set(...at);
  },
  clip: () => clip,
  importLibrary,
  turn: (p, turn) => {
    setTurn(p, turn);
    poseBody(0);
  },
  reach: (p, to) => {
    const limb = LIMBS[p];
    if (limb === undefined) return;
    part = p;
    handle.position.set(...to);
    reach(limb);
    poseBody(0);
  },
  spin: (p, turn) => {
    const bone = boneOf(p);
    if (bone === null) return;
    worldTurn(bone, turnToQuaternion(turn, new THREE.Quaternion()).multiply(bone.getWorldQuaternion(new THREE.Quaternion())));
    record(p);
    poseBody(0);
  },
  frame: goTo,
};
