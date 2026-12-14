// ========================================== IMPORTS =========================================== \\
//#region Imports
import type { AnnouncerCue } from '../../shared/core/Events';
import { surfaceAtIndex } from '../../shared/world/maps/materials';
import { VotePhase, type VotePhaseId } from '../../shared/net/Skirmish';
import { AudioGraph } from './AudioGraph';
import type { NoiseSpec, OscSpec } from './AudioSpecs';
//#endregion

// =========================================== TYPES ============================================ \\
//#region Types
/** One formant-shaped noise band. `at` is seconds from the start of the phrase. */
interface Syllable {
  readonly at: number;
  readonly freq: number;
  readonly freqEnd: number;
  readonly q: number;
  readonly level: number;
  readonly decay: number;
}

interface AnnouncerPhrase {
  readonly syllables: readonly Syllable[];
  /** Overall level, so an urgent call can be louder than a routine one. */
  readonly level: number;
  /** The low body under the phrase, Hz. */
  readonly bodyFrom: number;
  readonly bodyTo: number;
}
//#endregion

// ========================================= CONSTANTS ========================================== \\
//#region Constants
/**
 * The announcer's phrase book.
 *
 * Every call is two or three formant bands and a low body. What separates them is *shape* —
 * a rising pair reads as good news, a falling triple as bad, three short bright ones as
 * urgency. These are the numbers to move if a call lands wrong; there is no other lever.
 */
const ANNOUNCER_PHRASES: Readonly<Record<AnnouncerCue, AnnouncerPhrase>> = {
  matchStart: {
    syllables: [
      { at: 0, freq: 520, freqEnd: 700, q: 5.5, level: 0.5, decay: 0.16 },
      { at: 0.2, freq: 640, freqEnd: 480, q: 6, level: 0.44, decay: 0.2 },
    ],
    level: 0.9,
    bodyFrom: 128,
    bodyTo: 96,
  },
  fight: {
    syllables: [{ at: 0, freq: 780, freqEnd: 1180, q: 7, level: 0.62, decay: 0.19 }],
    level: 1,
    bodyFrom: 170,
    bodyTo: 104,
  },
  twoMinutes: {
    syllables: [
      { at: 0, freq: 600, freqEnd: 760, q: 6, level: 0.42, decay: 0.13 },
      { at: 0.17, freq: 700, freqEnd: 560, q: 6, level: 0.4, decay: 0.16 },
    ],
    level: 0.78,
    bodyFrom: 118,
    bodyTo: 92,
  },
  oneMinute: {
    syllables: [
      { at: 0, freq: 680, freqEnd: 880, q: 6.5, level: 0.46, decay: 0.12 },
      { at: 0.15, freq: 820, freqEnd: 640, q: 6.5, level: 0.44, decay: 0.15 },
    ],
    level: 0.86,
    bodyFrom: 130,
    bodyTo: 98,
  },
  thirtySeconds: {
    syllables: [
      { at: 0, freq: 820, freqEnd: 1020, q: 7, level: 0.48, decay: 0.1 },
      { at: 0.12, freq: 960, freqEnd: 1140, q: 7, level: 0.46, decay: 0.1 },
      { at: 0.24, freq: 1100, freqEnd: 820, q: 7, level: 0.5, decay: 0.15 },
    ],
    level: 0.94,
    bodyFrom: 150,
    bodyTo: 108,
  },
  leadTaken: {
    syllables: [
      { at: 0, freq: 560, freqEnd: 760, q: 5.5, level: 0.4, decay: 0.13 },
      { at: 0.14, freq: 780, freqEnd: 1000, q: 6, level: 0.42, decay: 0.17 },
    ],
    level: 0.72,
    bodyFrom: 120,
    bodyTo: 150,
  },
  leadLost: {
    syllables: [
      { at: 0, freq: 720, freqEnd: 560, q: 5.5, level: 0.4, decay: 0.14 },
      { at: 0.14, freq: 520, freqEnd: 380, q: 6, level: 0.42, decay: 0.19 },
    ],
    level: 0.72,
    bodyFrom: 140,
    bodyTo: 90,
  },
  victory: {
    syllables: [
      { at: 0, freq: 560, freqEnd: 720, q: 5, level: 0.5, decay: 0.18 },
      { at: 0.2, freq: 760, freqEnd: 960, q: 5.5, level: 0.52, decay: 0.2 },
      { at: 0.42, freq: 1000, freqEnd: 1320, q: 6, level: 0.56, decay: 0.3 },
    ],
    level: 1,
    bodyFrom: 110,
    bodyTo: 180,
  },
  defeat: {
    syllables: [
      { at: 0, freq: 620, freqEnd: 500, q: 5, level: 0.46, decay: 0.2 },
      { at: 0.22, freq: 470, freqEnd: 370, q: 5.5, level: 0.46, decay: 0.24 },
      { at: 0.48, freq: 340, freqEnd: 250, q: 6, level: 0.5, decay: 0.36 },
    ],
    level: 1,
    bodyFrom: 130,
    bodyTo: 62,
  },
  draw: {
    syllables: [
      { at: 0, freq: 600, freqEnd: 600, q: 6, level: 0.46, decay: 0.2 },
      { at: 0.24, freq: 600, freqEnd: 540, q: 6, level: 0.46, decay: 0.28 },
    ],
    level: 0.9,
    bodyFrom: 112,
    bodyTo: 100,
  },
};
//#endregion

// =================================== CLASS ProceduralAudio ==================================== \\
//#region Class ProceduralAudio
/**
 * The game's own voices, layered out of the two primitives in `AudioGraph` (brief S6.7).
 *
 * Everything audible in PROTOCOL SEVEN is a handful of `noiseBurst` and `oscHit` calls with
 * different numbers — that is the toolkit S6.7 asks for, and it is why M5 can add eleven
 * weapons without adding a synthesis engine. The weapon voices live next to the weapons,
 * in `weapons/WeaponAudio.ts`; what is here is the world: feet, landings and the slide.
 *
 * The bus architecture, the single convolver and the voice pool are all inherited from
 * `AudioGraph`, unchanged since M1.
 */
export class ProceduralAudio extends AudioGraph {
  /** A match built behind the loading pictures is not announced until it is on screen. */
  private announcerHeld = false;
  private heldCue: AnnouncerCue | null = null;

  // ====================================== PUBLIC METHODS ====================================== \\
  //#region Public Methods
  /**
   * Footstep: a short band-passed noise burst, coloured by the surface underfoot.
   * Heavy steps sit lower and louder and pick up a body thump, which is what separates
   * a sprint from a walk by ear.
   */
  playFootstep(
    x: number,
    y: number,
    z: number,
    speed: number,
    heavy: boolean,
    material: number,
    gain = 1,
  ): void {
    if (!this.hasContext) return;
    const surface = surfaceAtIndex(material);
    const intensity = Math.min(1, 0.35 + speed / 9) * gain;

    const spec = this.worldNoise(x, y, z);
    spec.roll = 'footstep';
    spec.filter = 'bandpass';
    spec.freq = surface.stepFreq * (heavy ? 0.62 : 1) * this.random(0.86, 1.16);
    spec.freqEnd = spec.freq * 0.7;
    spec.q = surface.stepQ;
    spec.level = (heavy ? 0.5 : 0.32) * intensity * surface.stepLevel;
    spec.attack = 0.004;
    spec.decay = heavy ? 0.14 : 0.09;
    spec.wet = 0.16;
    spec.rate = 1;
    this.noiseBurst(spec);

    if (!heavy) return;
    const osc = this.worldOsc(x, y, z);
    // The same curve as the burst above it (BACKLOG #56, found 2026-11-21 while fixing the
    // landing's). `worldOsc` sets the place and the bus and **not** `roll`, so this thump took
    // whatever the shared scratch carried — and its own test has been asserting `'footstep'`
    // and passing on a leftover from whichever test ran before it. The entry said the landing
    // was the only one in this file; it was not.
    osc.roll = 'footstep';
    osc.type = 'sine';
    osc.freq = this.random(115, 150);
    osc.freqEnd = osc.freq * 0.45;
    osc.level = 0.28 * intensity;
    osc.attack = 0.006;
    osc.decay = 0.11;
    osc.wet = 0.1;
    osc.filterFreq = 400;
    osc.filterQ = 0.6;
    this.oscHit(osc);
  }

  /** Landing: fuller and lower than a footstep, scaled by impact speed. */
  playLanding(
    x: number,
    y: number,
    z: number,
    impactSpeed: number,
    material: number,
    gain = 1,
  ): void {
    if (!this.hasContext) return;
    const t = Math.min(1, impactSpeed / 11) * gain;
    if (t < 0.08) return;
    const surface = surfaceAtIndex(material);

    const spec = this.worldNoise(x, y, z);
    spec.roll = 'footstep';
    spec.filter = 'bandpass';
    spec.freq = surface.stepFreq * 0.42 * this.random(0.9, 1.1);
    spec.freqEnd = spec.freq * 0.6;
    spec.q = surface.stepQ * 0.8;
    spec.level = (0.3 + 0.45 * t) * surface.stepLevel;
    spec.attack = 0.004;
    spec.decay = 0.16 + 0.1 * t;
    spec.wet = 0.3;
    spec.rate = 1;
    this.noiseBurst(spec);

    const osc = this.worldOsc(x, y, z);
    // The same curve as the burst above it (BACKLOG #56, fixed 2026-11-21). This field was the
    // one of fifteen `playLanding` did not set, so the thump took whatever the previous
    // oscillator had left on the shared scratch: usually `'footstep'`, because you normally
    // take a step before you land, and `'world'` after a UI sound or on the first landing of a
    // match — `refDistance` 2.6 and `rolloff` 1.1 against 1.6 and 1.6, so it carried noticeably
    // further than it was tuned to.
    osc.roll = 'footstep';
    osc.type = 'sine';
    osc.freq = this.random(95, 125);
    osc.freqEnd = osc.freq * 0.42;
    osc.level = 0.25 + 0.5 * t;
    osc.attack = 0.006;
    osc.decay = 0.16 + 0.08 * t;
    osc.wet = 0.12;
    osc.filterFreq = 320;
    osc.filterQ = 0.6;
    this.oscHit(osc);
  }

  /**
   * The sustained slide scrape, coloured by the surface being slid across.
   *
   * M1 played ordinary footsteps through a slide, which was a genuine feel bug: the
   * stance machine was right and the audio was lying about it. A slide is one continuous
   * event, so it gets the graph's one sustained bed rather than a stream of bursts.
   */
  setSlide(active: boolean, x: number, y: number, z: number, speed: number, material = 0): void {
    const surface = surfaceAtIndex(material);
    const level = active ? Math.min(0.42, 0.1 + speed * 0.045) * surface.stepLevel : 0;
    this.setSustainedBed(active, x, y, z, level, surface.stepFreq * 0.4);
  }

  /** Keep the next call for `releaseAnnouncer` instead of speaking it. */
  holdAnnouncer(): void {
    this.announcerHeld = true;
    this.heldCue = null;
  }

  /** End a hold. `speak` says the call kept, if there was one; false drops it. */
  releaseAnnouncer(speak: boolean): void {
    const cue = this.heldCue;
    this.announcerHeld = false;
    this.heldCue = null;
    if (speak && cue !== null) this.playAnnouncer(cue);
  }

  /**
   * An announcer sting (brief S6.5).
   *
   * Filtered noise bands in the vocal formant range, sequenced on the audio clock — not
   * speech. Speech synthesis of actual lines is out of reach without assets and worse than
   * nothing when it lands badly, so what the player hears is the *shape* of a call: two
   * short syllables for a time warning, three rising ones for a win, three falling for a
   * loss. A band-passed noise burst with a formant sweep and a Q around six is recognisably
   * voice-shaped without pretending to be a word.
   *
   * Everything goes on the `ui` bus, which is routed around the world's low-pass and the
   * duck — so a call still cuts through when you are on 12 HP and the world has gone woolly.
   * The world ducks under it for the length of the phrase.
   */
  playAnnouncer(cue: AnnouncerCue): void {
    if (this.announcerHeld) {
      this.heldCue = cue;
      return;
    }
    if (!this.hasContext) return;
    const phrase = ANNOUNCER_PHRASES[cue];
    let span = 0;

    for (const syllable of phrase.syllables) {
      const spec = this.uiNoise();
      spec.filter = 'bandpass';
      spec.freq = syllable.freq;
      spec.freqEnd = syllable.freqEnd;
      spec.q = syllable.q;
      spec.level = syllable.level * phrase.level;
      spec.attack = 0.012;
      spec.decay = syllable.decay;
      spec.wet = 0;
      spec.rate = 1;
      this.noiseBurst(spec, syllable.at);
      span = Math.max(span, syllable.at + syllable.decay);
    }

    // A low body under the phrase, so a call has authority rather than sounding like static.
    const body = this.uiOsc();
    body.type = 'sine';
    body.freq = phrase.bodyFrom;
    body.freqEnd = phrase.bodyTo;
    body.level = 0.3 * phrase.level;
    body.attack = 0.01;
    body.decay = Math.max(0.18, span * 0.7);
    body.wet = 0;
    body.filterFreq = 700;
    body.filterQ = 0.7;
    this.oscHit(body);

    this.duckWorld(span + 0.3);
  }

  /**
   * One heartbeat: lub, then dub (brief S6.4).
   *
   * On the `ui` bus and non-positional, because it is inside the player's head rather than
   * somewhere in the room — which is also why it is the one sound that gets *louder* as the
   * world gets quieter. `intensity` is 0..1 and comes from how far below the low-health
   * threshold the player is.
   */
  playHeartbeat(intensity: number): void {
    if (!this.hasContext) return;
    const t = Math.max(0, Math.min(1, intensity));
    const level = 0.34 + 0.4 * t;

    const beat = this.uiOsc();
    beat.type = 'sine';
    beat.filterFreq = 220;
    beat.filterQ = 0.9;
    beat.wet = 0;

    beat.freq = 58;
    beat.freqEnd = 36;
    beat.level = level;
    beat.attack = 0.008;
    beat.decay = 0.17;
    this.oscHit(beat);

    // The second beat is quieter and closer than a listener expects, which is what makes
    // two thumps read as one heart rather than two drums.
    beat.freq = 50;
    beat.freqEnd = 32;
    beat.level = level * 0.72;
    beat.attack = 0.008;
    beat.decay = 0.14;
    this.oscHit(beat, 0.155);
  }

  /**
   * The ring after a flashbang (M5, S6.3).
   *
   * A long, quiet, very high sine on the `ui` bus, non-positional. It is inside the head
   * like the heartbeat, and for the same reason it must not be routed through the world:
   * the flash installs a low-pass on everything *else*, and a ring behind that low-pass
   * would be the one sound the effect made inaudible.
   */
  playRing(intensity: number): void {
    if (!this.hasContext) return;
    const t = Math.max(0, Math.min(1, intensity));
    const spec = this.uiOsc();
    spec.type = 'sine';
    spec.freq = 4200;
    spec.freqEnd = 3100;
    spec.level = 0.1 + 0.16 * t;
    spec.attack = 0.02;
    spec.decay = 1.2 + 2.4 * t;
    spec.wet = 0;
    spec.filterFreq = 12000;
    spec.filterQ = 0.7;
    this.oscHit(spec);
  }

  /** Short sine sweep. The UI vocabulary (S6.7). */
  playUiSweep(from: number, to: number, level: number, decay: number): void {
    const spec = this.uiOsc();
    spec.type = 'sine';
    spec.freq = from;
    spec.freqEnd = to;
    spec.level = level;
    spec.attack = 0.003;
    spec.decay = decay;
    spec.wet = 0;
    spec.filterFreq = 12000;
    spec.filterQ = 0.7;
    this.oscHit(spec);
  }

  /**
   * A ballot opening (M11 §6.4; playtest round 4, F13).
   *
   * Two rising notes on the `ui` bus, non-positional, because it is a thing the *interface* just
   * did rather than a thing that happened somewhere in the room. It has to cut through a
   * firefight — §4.20's whole premise is that the ballot arrives while you are still shooting —
   * without reading as a threat: a rising pair asks a question, and every falling cue in the
   * project already means something bad (`playUiSweep(720, 300, ...)` is the dry fire).
   *
   * **One generator, two pitches.** The mode ballot and the map ballot are two stages of one
   * question, so the map's cue is the same figure a fourth higher rather than a different sound:
   * recognisably the same event, and distinguishable without looking up from the fight. A second
   * sound would have to be designed against this one and would drift from it.
   *
   * The second note is delayed with `oscHit`'s own `delay` argument, which is the mechanism this
   * file already has for a multi-part sting. It was a slow `attack` in the first version, and
   * that was wrong: `AudioGraph.oscHit` schedules the voice's release from `decay` alone
   * (`endsAt = now + decay + 0.05`, `osc.stop(now + decay + 0.02)`), so an attack longer than a
   * moment is an envelope the voice is recycled out from under. `delay` moves the whole voice —
   * envelope, sweep and source — onto the audio clock instead.
   *
   * Fired on the phase **edge** and never on the broadcast — see `ballotOpened`, and
   * `VoteOverlay.apply` for where the edge is taken.
   */
  playBallotOpen(phase: VotePhaseId): void {
    if (!this.hasContext) return;
    // A fourth up for the map, which is the second half of the same question.
    const root = phase === VotePhase.MAP_VOTE ? 587 : 440;

    this.playUiSweep(root, root * 4 / 3, 0.22, 0.16);

    const second = this.uiOsc();
    second.type = 'triangle';
    second.freq = root * 4 / 3;
    second.freqEnd = root * 2;
    second.level = 0.16;
    second.attack = 0.006;
    second.decay = 0.28;
    second.wet = 0.12;
    second.filterFreq = 9000;
    second.filterQ = 0.7;
    this.oscHit(second, 0.12);
  }

  /**
   * One XP row landing on the summary screen (M6, S6.1).
   *
   * A short bright blip that climbs a fifth over the first eight rows and then holds. The
   * climb is what makes a long breakdown feel like it is *building* rather than repeating,
   * and it is capped because a twelve-row match should not end on a whistle.
   */
  playXpTick(index: number): void {
    const step = Math.min(index, 7);
    const freq = 880 * Math.pow(2, step / 24);
    this.playUiSweep(freq, freq * 1.35, 0.085, 0.09);
  }

  /**
   * The level-up flourish (M6, S6.1: "give it weight, timing and audio").
   *
   * Three layers, and the low one is the whole point: a rising sine gives the *shape*, a
   * band of filtered noise gives it air, and a low body an octave under gives it the
   * weight that separates a level-up from a menu confirmation. Everything is on the `ui`
   * bus and non-positional, because it happens to you rather than somewhere in the room.
   */
  playLevelUp(): void {
    if (!this.hasContext) return;

    this.playUiSweep(392, 1046, 0.3, 0.62);

    const body = this.uiOsc();
    body.type = 'triangle';
    body.freq = 98;
    body.freqEnd = 196;
    body.level = 0.34;
    body.attack = 0.012;
    body.decay = 0.75;
    body.wet = 0.18;
    body.filterFreq = 2600;
    body.filterQ = 0.9;
    this.oscHit(body);

    const air = this.uiNoise();
    air.filter = 'bandpass';
    air.freq = 3200;
    air.freqEnd = 6400;
    air.q = 1.4;
    air.level = 0.16;
    air.attack = 0.006;
    air.decay = 0.34;
    air.wet = 0.3;
    air.rate = 1;
    this.noiseBurst(air);
  }

  // -- the splash (M17, C6) ----------------------------------------------------

  /**
   * The splash's opening hum: the floor the three bass hits land on.
   *
   * Stage 2 used to begin on the gesture whether or not the logo's four cuts had decoded, so
   * the first *boom* could arrive out of silence over an empty screen. The hum is what stage 0
   * holds while they decode: a low sine swelling over most of a second, so the first hit comes
   * out of something rather than out of nothing.
   *
   * One burst and not a sustained source. `oscHit` stops its oscillator at `decay` without
   * counting `attack`, so the envelope is cut before it has finished falling -- but an
   * exponential ramp is 42 dB down by then, which is silence. A second sustained bed for this
   * would be a new kind of voice in the graph for one sound at the title screen.
   */
  playSplashHum(): void {
    if (!this.hasContext) return;

    const hum = this.uiOsc();
    hum.type = 'sine';
    hum.freq = 44;
    hum.freqEnd = 58;
    hum.level = 0.1;
    // The rise is the point, and it is most of stage 0. See `STAGE_ZERO_SECONDS` in `Splash`.
    hum.attack = 0.8;
    hum.decay = 2.6;
    hum.wet = 0.3;
    hum.filterFreq = 160;
    hum.filterQ = 0.7;
    this.oscHit(hum);
  }

  /**
   * One of the splash's bass hits: the word striking the skull.
   *
   * A sine dropping an octave and a half from a low fundamental, with a short click of noise
   * on the front so the hit has an edge — the *"boom"* of the brief's *"boom boom boom"*. The
   * three land a little harder each time (`index` 0..2), which is what makes them a figure
   * rather than one sound thrice. On the `ui` bus, non-positional: nothing is happening in a
   * room yet.
   */
  playSplashHit(index: number): void {
    if (!this.hasContext) return;
    const weight = 1 + 0.18 * Math.min(index, 2);

    const body = this.uiOsc();
    body.type = 'sine';
    body.freq = 110;
    body.freqEnd = 38;
    body.level = 0.5 * weight;
    body.attack = 0.004;
    body.decay = 0.55;
    body.wet = 0.25;
    body.filterFreq = 900;
    body.filterQ = 0.8;
    this.oscHit(body);

    const click = this.uiNoise();
    click.filter = 'lowpass';
    click.freq = 2400;
    click.freqEnd = 300;
    click.q = 0.9;
    click.level = 0.22 * weight;
    click.attack = 0.002;
    click.decay = 0.12;
    click.wet = 0.2;
    click.rate = 1;
    this.noiseBurst(click);
  }

  /**
   * The shockwave: the *"Tcssshhhhhhoooooo"* — a hiss that opens bright and closes low over a
   * second and a half, which is a noise burst whose filter sweeps down, and a low swell under
   * it so the wave has a floor.
   */
  playSplashShock(): void {
    if (!this.hasContext) return;

    const hiss = this.uiNoise();
    hiss.filter = 'lowpass';
    hiss.freq = 9000;
    hiss.freqEnd = 180;
    hiss.q = 0.7;
    hiss.level = 0.34;
    hiss.attack = 0.01;
    hiss.decay = 1.5;
    hiss.wet = 0.45;
    hiss.rate = 1;
    this.noiseBurst(hiss);

    const floor = this.uiOsc();
    floor.type = 'triangle';
    floor.freq = 70;
    floor.freqEnd = 45;
    floor.level = 0.22;
    floor.attack = 0.02;
    floor.decay = 1.2;
    floor.wet = 0.3;
    floor.filterFreq = 600;
    floor.filterQ = 0.7;
    this.oscHit(floor);
  }

  /**
   * The light: a chime and a whoosh as the logo brightens and the menu arrives. The chime is
   * the level-up's rising shape a fifth higher with a second partial under it, and the whoosh
   * a band of air that rises with it — a pleasant ending, the brief's words, not a hit.
   */
  playSplashChime(): void {
    if (!this.hasContext) return;

    this.playUiSweep(587, 1568, 0.26, 0.9);

    const under = this.uiOsc();
    under.type = 'triangle';
    under.freq = 294;
    under.freqEnd = 784;
    under.level = 0.16;
    under.attack = 0.02;
    under.decay = 1.1;
    under.wet = 0.35;
    under.filterFreq = 5000;
    under.filterQ = 0.7;
    this.oscHit(under, 0.06);

    const air = this.uiNoise();
    air.filter = 'bandpass';
    air.freq = 1200;
    air.freqEnd = 7000;
    air.q = 1.1;
    air.level = 0.14;
    air.attack = 0.15;
    air.decay = 0.9;
    air.wet = 0.4;
    air.rate = 1;
    this.noiseBurst(air);
  }

  // -- the debrief (M18) ---------------------------------------------------------

  /**
   * The result landing: VICTORY, DEFEAT or DRAW striking the screen.
   *
   * The splash's hit — a sine dropping from a low fundamental with a click of noise on its
   * front — at the splash's second weight, and for a win a bright partial over it so the
   * word rings rather than only lands; a loss keeps the drop alone, and lower. The same
   * generator as the splash on purpose: the debrief is the splash's ending, and the two
   * sounds should be heard as one house's.
   */
  playDebriefHit(kind: 'WIN' | 'LOSS' | 'DRAW'): void {
    if (!this.hasContext) return;
    const win = kind === 'WIN';

    const body = this.uiOsc();
    body.type = 'sine';
    body.freq = win ? 110 : 88;
    body.freqEnd = win ? 40 : 30;
    body.level = 0.5;
    body.attack = 0.004;
    body.decay = win ? 0.6 : 0.9;
    body.wet = 0.25;
    body.filterFreq = 900;
    body.filterQ = 0.8;
    this.oscHit(body);

    const click = this.uiNoise();
    click.filter = 'lowpass';
    click.freq = win ? 2600 : 1400;
    click.freqEnd = 300;
    click.q = 0.9;
    click.level = 0.2;
    click.attack = 0.002;
    click.decay = 0.12;
    click.wet = 0.2;
    click.rate = 1;
    this.noiseBurst(click);

    if (win) this.playUiSweep(1046, 1318, 0.12, 0.5);
  }

  /**
   * The turn from the result to the podium: the plates lift and the card drops. A band of
   * air rising with a short sine under it — the chime's whoosh without the chime — so the
   * screen is heard to move without a note being played over it.
   */
  playDebriefSweep(): void {
    if (!this.hasContext) return;
    this.playUiSweep(220, 660, 0.1, 0.45);

    const air = this.uiNoise();
    air.filter = 'bandpass';
    air.freq = 900;
    air.freqEnd = 5200;
    air.q = 1.1;
    air.level = 0.14;
    air.attack = 0.04;
    air.decay = 0.55;
    air.wet = 0.35;
    air.rate = 1;
    this.noiseBurst(air);
  }

  /**
   * A medal landing on the podium: bronze, silver, gold, in that order and each a note
   * higher — the three make a chord as they land, and the gold's carries a second partial so
   * the first place is heard to be first. `rank` is 0 for gold, 1 for silver, 2 for bronze.
   */
  playDebriefMedal(rank: number): void {
    if (!this.hasContext) return;
    const freq = rank <= 0 ? 784 : rank === 1 ? 659 : 523;
    this.playUiSweep(freq * 0.97, freq, 0.2, 0.4);

    const under = this.uiOsc();
    under.type = 'triangle';
    under.freq = freq / 2;
    under.freqEnd = freq / 2;
    under.level = rank <= 0 ? 0.16 : 0.1;
    under.attack = 0.006;
    under.decay = rank <= 0 ? 0.7 : 0.45;
    under.wet = 0.3;
    under.filterFreq = 5000;
    under.filterQ = 0.7;
    this.oscHit(under, 0.02);
  }
  //#endregion

  // ===================================== PRIVATE METHODS ====================================== \\
  //#region Private Methods
  /** True once `start()` has built the graph. Guards the composed sounds. */
  private get hasContext(): boolean {
    return this.poolSize > 0;
  }

  /** Seeded jitter, so a recorded session replays identically (S2 bans Math.random). */
  private random(min: number, max: number): number {
    return this.rng.range(min, max);
  }

  /**
   * The shared noise spec, routed as a sound that happens somewhere in the world.
   *
   * Returns the scratch rather than a new object: a 700 RPM weapon plus footsteps would
   * otherwise allocate a spec per layer per shot. The caller fills in the rest.
   */
  private worldNoise(x: number, y: number, z: number): NoiseSpec {
    const spec = this.noiseScratch;
    spec.x = x;
    spec.y = y;
    spec.z = z;
    spec.positional = true;
    spec.bus = 'sfx';
    return spec;
  }

  /** The shared oscillator spec, routed as a sound that happens somewhere in the world. */
  private worldOsc(x: number, y: number, z: number): OscSpec {
    const spec = this.oscScratch;
    spec.x = x;
    spec.y = y;
    spec.z = z;
    spec.positional = true;
    spec.bus = 'sfx';
    return spec;
  }

  /**
   * The shared noise spec, routed as a sound that happens *to the player*.
   *
   * The `ui` bus is routed around the world's low-pass and the duck, which is what keeps a
   * call or a heartbeat in front of a world that has gone quiet and woolly.
   */
  private uiNoise(): NoiseSpec {
    const spec = this.noiseScratch;
    spec.x = 0;
    spec.y = 0;
    spec.z = 0;
    spec.positional = false;
    spec.bus = 'ui';
    return spec;
  }

  /** The shared oscillator spec, routed as a sound that happens *to the player*. */
  private uiOsc(): OscSpec {
    const spec = this.oscScratch;
    spec.x = 0;
    spec.y = 0;
    spec.z = 0;
    spec.positional = false;
    spec.bus = 'ui';
    return spec;
  }
  //#endregion
}
//#endregion
