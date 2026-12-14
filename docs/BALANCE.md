# PROTOCOL SEVEN — Balance

The reference for every future tuning argument (brief S6.5).

Every number below was **measured**, not calculated. `debug/ArsenalHarness.ts` drives a real
`WeaponSystem` through a real `Ballistics` into a real `DamageSystem` against a real
`TargetDummy` wearing the shared `HUMANOID_RIG`, and counts sim ticks. Nothing here
reimplements a damage rule in order to check it — if this table and the game ever disagree,
the table is the thing that is wrong.

Reproduce it:

```bash
npm run dev
```

then, in the browser console:

```js
fetch('/verify/arsenal.js').then(r => r.text()).then(eval)
__verifyArsenal.balance()      // the table, as a console table and as Markdown
__p7.balanceTable()      // just the Markdown, ready to paste back over this file
```

The debug overlay has a **MEASURE BALANCE TABLE** button in the *Arsenal* panel that runs
the same measurement and copies the Markdown to the clipboard.

---

## How to read it

Each cell is `seconds / trigger pulls`. The clock starts on **the first round that lands on
a full-health target** and stops on the one that drops it, so a one-shot kill is `0.000 / 1`
— the weapon needed no time at all, only one pull. A dash means the weapon could not kill
inside six seconds of continuous fire, which is a real result and not a failure to measure.

The shotgun's cells carry a second figure, `(Np)`: one shell is one trigger pull and eight
independent hitscan rays, and reporting "6 shots" for a single one-shot kill would be
describing the pellets rather than the weapon.

### What is held constant

- **Spread and recoil are zeroed for the measurement.** A TTK table answers *how fast can
  this weapon kill*, not *how likely is it to*. Leaving the cone in would make every figure
  a distribution and this a different document. Recoil still shapes the fight — it is what
  the pattern plots in the F1 overlay are for — but it does not belong in this table.
- **The pellet cone is not zeroed.** A shotgun's spread *is* the weapon. Its dash at 25 m is
  the honest answer, and it is exactly the spikiness S6.5 asks to be verified.
- **Health regeneration is off** for the target, so a slow weapon is measured against 200 HP
  rather than against 200 HP plus whatever came back while it was firing.
- **Reloads count.** A weapon that empties its magazine before it kills keeps firing through
  the reload, because that is what actually happens.
- Every shot is aimed at the centre of the chest box or the head box, from the eye, aimed
  down sights.

---

## Chest (upper torso)

| Weapon | Class | RPM | 5 m | 15 m | 25 m | 40 m |
|---|---|---:|---:|---:|---:|---:|
| M4 CARBINE | AR | 700 | 0.417 / 6 | 0.417 / 6 | 0.417 / 6 | 0.600 / 8 |
| VULCAN 74 | AR | 620 | 0.483 / 6 | 0.483 / 6 | 0.483 / 6 | 0.667 / 8 |
| HALCYON B5 | AR | 820 | 0.350 / 6 | 0.350 / 6 | 0.500 / 8 | 0.500 / 8 |
| LONGBOW MK3 | AR | 480 | 0.500 / 5 | 0.500 / 5 | 0.500 / 5 | 0.617 / 6 |
| WASP 9 | SMG | 1000 | 0.283 / 6 | 0.533 / 10 | 0.767 / 14 | 0.767 / 14 |
| MERIDIAN P40 | SMG | 780 | 0.383 / 6 | 0.450 / 7 | 0.833 / 12 | 0.833 / 12 |
| BREACHER 12 | SHOTGUN | 90 | 0.000 / 1 (8p) | 1.317 / 3 (12p) | 3.317 / 6 (16p) | — |
| BASTION 249 | LMG | 550 | 0.650 / 7 | 0.650 / 7 | 0.650 / 7 | 0.750 / 8 |
| MONOLITH 60 | LMG | 650 | 0.633 / 8 | 0.633 / 8 | 0.633 / 8 | 0.733 / 9 |
| KESTREL .338 | SNIPER | 48 | 0.000 / 1 | 0.000 / 1 | 0.000 / 1 | 0.000 / 1 |
| VANTAGE SR | SNIPER | 100 | 0.583 / 2 | 0.583 / 2 | 0.583 / 2 | 1.183 / 3 |
| TALON 9 | PISTOL | 400 | 0.900 / 7 | 0.900 / 7 | 1.200 / 9 | 1.350 / 10 |

## Head

| Weapon | Class | RPM | 5 m | 15 m | 25 m | 40 m |
|---|---|---:|---:|---:|---:|---:|
| M4 CARBINE | AR | 700 | 0.333 / 5 | 0.333 / 5 | 0.333 / 5 | 0.500 / 7 |
| VULCAN 74 | AR | 620 | 0.383 / 5 | 0.383 / 5 | 0.383 / 5 | 0.567 / 7 |
| HALCYON B5 | AR | 820 | 0.283 / 5 | 0.283 / 5 | 0.433 / 7 | 0.433 / 7 |
| LONGBOW MK3 | AR | 480 | 0.367 / 4 | 0.367 / 4 | 0.367 / 4 | 0.367 / 4 |
| WASP 9 | SMG | 1000 | 0.233 / 5 | 0.467 / 9 | 0.650 / 12 | 0.650 / 12 |
| MERIDIAN P40 | SMG | 780 | 0.300 / 5 | 0.383 / 6 | 0.767 / 11 | 0.767 / 11 |
| BREACHER 12 | SHOTGUN | 90 | 0.650 / 2 (6p) | 1.317 / 3 (10p) | 3.317 / 6 (15p) | — |
| BASTION 249 | LMG | 550 | 0.533 / 6 | 0.533 / 6 | 0.533 / 6 | 0.650 / 7 |
| MONOLITH 60 | LMG | 650 | 0.550 / 7 | 0.550 / 7 | 0.550 / 7 | 0.633 / 8 |
| KESTREL .338 | SNIPER | 48 | 0.000 / 1 | 0.000 / 1 | 0.000 / 1 | 0.000 / 1 |
| VANTAGE SR | SNIPER | 100 | 0.583 / 2 | 1.183 / 3 (2p) | 1.183 / 3 (2p) | 1.183 / 3 (2p) |
| TALON 9 | PISTOL | 400 | 0.750 / 6 | 0.750 / 6 | 1.050 / 8 | 1.200 / 9 |

The shotgun's head column is *worse* than its chest column at close range, which looks
backwards and is not: aiming at a head puts most of the cone past the silhouette, so fewer
pellets land. Aiming a shotgun at the chest is correct play and the table says so.

---

## Does anything dominate all ranges?

Measured 2026-12-14, against 200 health.

| Band | Fastest chest kill | What it gives up |
|---|---|---|
| any range, one shot | **KESTREL** | one round, then a 2.0 s reload; scope glint and sway; a limb does not kill |
| 0–9 m, one shot | **BREACHER 12** | needs all eight pellets; 3 shells at 15 m, 6 at 25 m, nothing at 40 m |
| 0–9 m, automatic | **WASP 9**, 0.283 s | 0.767 s from 25 m |
| 9–40 m, automatic | **HALCYON B5**, 0.350–0.500 s | the worst AR falloff |

The LMGs (0.63–0.65 s) are now slower to kill than every assault rifle; what they keep is the
magazine. The VANTAGE takes two hits, 0.583 s apart.

The flamethrower is a cone and not in these tables: 8 m, and held in the jet a body is dead in
1.1 s with the burn alongside (asserted in `StreakWeapons.test.ts`). Half a second of contact
is enough, once the burn has run out.

### Why "upper torso" and not "torso"

The M2 hitbox rig already splits the torso into a `chest` box and an `abdomen` box, and
`upperTorsoMult` on the `WeaponDef` applies to the chest only; only the two snipers set it away
from 1.0. It decides the VANTAGE's two-hit range. It no longer decides anything on the KESTREL,
whose 200 base kills on the gut as well.

---

## Attachments

Measured on the M4 CARBINE by `ArsenalHarness.measureAttachments`, which resolves the def
and reads the numbers back off it. The laser figure additionally comes out of a live
`WeaponSystem.spreadDeg` — the same value the crosshair and the ballistics use.

| Attachment | Benefit (measured) | Cost (measured) |
|---|---|---|
| HYBRID OPTIC | ADS cone 0.180° → **0.130°** (−0.050°, −28%) | ADS **280.0 → 319.2 ms** (**+39.2 ms**) |
| SUPPRESSOR | No minimap ping on fire | Falloff end **42.0 → 37.8 m** (−10%) |
| EXTENDED MAG | Magazine **30 → 45** (+50%) | Reload **2.050 → 2.563 s** (+25%) |
| VERTICAL FOREGRIP | Vertical recoil scale **1.00 → 0.75** (−25%) | ADS **280.0 → 304.3 ms** (**+24.3 ms**) |
| TACTICAL LASER | Hip cone **1.900° → 1.520°** (**−0.380°**, −20%) | Dot visible to enemies while aimed |

Nothing in that table is free, and nothing in it is cosmetic. Resolution is a pure function
(`resolveWeaponDef`) verified by `verifyAttachmentPurity`: five checks, including writing
into one resolved def and confirming the value does not appear in a second def resolved from
the same base.

---

## The slide-cancel retune

S6.5 asks whether sliding into a room beats the fastest ADS in the arsenal now that TTK
exists, and to lengthen the lockout if it does. Both halves were measured.

### What was measured

| Figure | Before | After |
|---|---|---|
| Slide entry speed | 8.000 m/s | 8.000 m/s |
| Slide-to-fire, M4 CARBINE | 0.217 s | 0.217 s |
| Distance travelled before the weapon is up | 1.702 m | 1.702 m |
| Speed at the moment it can fire | 7.610 m/s | 7.610 m/s |
| Fastest ADS in the arsenal | 0.175 s (WASP 9) | 0.175 s (WASP 9) |
| Fastest sprint-out in the arsenal | **0.120 s** (TALON 9) | **0.180 s** (HALCYON B5) |
| Tactical-sprint lockout after a slide | 1.000 s | **1.250 s** |
| Peak sustained speed, 60 s adversarial chain | 7.943 m/s | **7.897 m/s** |
| Peak instantaneous speed | 8.200 m/s | 8.200 m/s |
| **Fireable fraction across a 30 s slide-cancel chain** | — | **0.000** |

### What it says

Two findings, and only one of them is about the lockout.

**The chained exploit does not exist.** Across thirty adversarial seconds of slide-cancel
chaining — 22 slides, 7.897 m/s peak sustained — the weapon is fireable on **zero** ticks.
Chaining requires continuous sprint, sprint lowers the weapon, and the 0.12 s slide segments
before each jump-cancel are shorter than any weapon's sprint-out time. A player moving at
7.9 m/s is a player who cannot shoot, which is precisely what the rule exists to guarantee.

**The single entry was 45 ms inside the fastest ADS, and it was not the lockout's fault.**
Firing while sliding became legal in M5 (the M4 playtest note), so `sprintOutTime` is now
also slide-out time. At 0.12 s and 0.13 s the TALON and the WASP came up *before* a defender
who chose to aim could finish a 0.175 s ADS. That 45 ms lived in the weapon defs, not in the
movement rule.

### What changed

- `slideTacLockout` **1.00 → 1.25 s**. The literal instruction, taken even though the
  measurement says chaining was already fully paid for. It costs a quarter second on a
  manoeuvre nobody can shoot out of, and it moved peak sustained speed from 7.943 to 7.897.
- `WASP 9`, `MERIDIAN P40` and `TALON 9` `sprintOutTime` → **0.18 s**, so that **no weapon in
  the arsenal becomes fireable out of a slide faster than the fastest ADS in it**. This is
  where the 45 ms actually was.

Structure untouched: the rule is still "a slide sets a tactical-sprint lockout and a slide
cooldown on exit, both measured from the end of the slide". Only numbers moved.

### The ceiling still bounds bot aim leading

`tacSprintSpeed` was **not** changed — the ceiling is still 8.2 m/s instantaneous and now
7.897 m/s sustained, slightly *below* what M3 measured. Bot lead is
`leadFraction × target velocity`, so a ceiling that did not rise cannot break a lead that
held at the old one. Re-verified in play: see PLAN.md's M5 verification table.

---

## The 200-health re-pricing (2026-12-14)

Health was doubled on 2026-09-23 and the weapon table was left where it was, so both snipers
had stopped one-shotting and the shotgun could not kill at 15 m. The numbers below are the
human's calls after playing it.

| Weapon | Change |
|---|---|
| KESTREL .338 | damage 98/92 → **200/200**, magazine 5 → **1**, reload 3.1/3.9 → **2.0 s**, no magazine attachment |
| VANTAGE SR | RPM 200 → **100** |
| BASTION 249 | RPM 650 → **550**, damage 36/28 → **30/24** |
| MONOLITH 60 | RPM 800 → **650**, damage 31/26 → **26/22** |
| BREACHER 12 | damage 18/7 → **26/14**, falloff 6–13 → **9–20 m**, pellet cone 2.6° → **2.1°**; bots push less with it (`pushScale` 1.9 → 1.4) |
| FLAMETHROWER | range 9 → **8 m**, far damage 6 → **10**, burn 10 → **40** a second |

## Changes this pass made, and why

Each of these was a *measurement* finding — the first run of the table produced a number
that was wrong, and the def moved to fix it.

| Weapon | Change | Why |
|---|---|---|
| WASP 9 | RPM 900 → **1000**, falloff start 8 → 7 m | At 900 its 3-shot took 0.133 s and so did the HALCYON's. An assault rifle matching the fastest SMG inside the SMG's own band is the one thing an SMG must not lose. Now 0.117 s. |
| MERIDIAN P40 | near damage 30 → **34** | At 30 it was a 4-shot everywhere and therefore worse than the baseline carbine at every range including its own — an SMG with no band it wins. Now a 3-shot inside 12 m. |
| BREACHER 12 | far damage 4 → **7**, falloff end 14 → **13 m** | At 4 the shotgun could not kill *at all* at 15 m inside six seconds. Spiky is the design; a hard wall past which the weapon literally cannot win is a weapon nobody carries. |
| All weapons | `headshotMult` 2.0 → **1.45–1.95** | M2's own PLAN.md note: a 2.0x multiplier on an AR makes a two-shot headshot kill at 26 m for a 0.086 s TTK, and M5 was told to expect bringing it toward 1.3–1.5x once weapons exist that are *supposed* to one-shot. Snipers keep 1.8–1.95. |
