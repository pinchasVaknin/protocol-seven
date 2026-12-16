# PROTOCOL SEVEN — Server-side visibility

Security audit 2026-10-04, finding S4: every client was told where every player is, so a modified
client could draw enemies through walls. This document says what leaked, what the server sends
instead, what that costs, how it is proved, and which decisions were the human's.

**Phases 1 and 2 are built** (2026-10-04/05). Snapshots are culled per seat (*Phase 1, as built*);
footsteps, jumps and landings reach only the players who could hear them, shots, hits and kills only
in the form each player may have them (protocol 29), and the S&D bomb only where each player's own
snapshot puts its carrier (*Phase 2, as built*). Each section records where the build departed from
this design and what it measured; *What is still on the wire* lists what a modified client is still
sent, and why.

---

## What leaks today

Two channels carry positions, and both go to every seat in an instance regardless of who could
perceive what.

**Snapshots.** `MatchInstance.buildEntities` flattens the whole roster — every player and every
bot — once per snapshot tick, and `sendSnapshots` hands that one list to every seat's encoder
at 20 Hz. Each `EntitySnapshot` carries position, yaw, pitch, velocity, stance, height, **health**,
weapon, character and the `EFlag` bits (alive, firing, ADS, sprinting, throwing, burning…).

**Events.** `EventCollector` turns the authoritative bus into one encoded frame per tick and sends
it to every client. Four of its events carry positions:

| Event | Carries | What a modified client gets |
|---|---|---|
| `Fired` | muzzle origin and the round's terminus | every shooter's position — **suppressed ones too**: the ping itself is right since protocol v27 (the server carries the resolved weapon's answer, so a suppressed shot no longer pings), but the origin of every shot is on the wire either way |
| `Damage` | the hit position, source and target | where fights are, map-wide |
| `Footstep` | the stepping body's position | every moving body, through any wall. Crouch-walking and Dead Silence are silent to *bots* (`BotDirector`) but the event still reaches every human client |
| `Pose` | jump and land positions | the same |

**Already right, and the model for the rest:** UAV contacts are built per recipient and sent only
to the team whose UAV recorded them (`SeatChannels.sendStreaks`), and Ghost keeps a body out of
that list. The scoreboard and the killfeed carry no positions.

**What that buys a cheater**, with no change to anything the server decides: boxes on every enemy
through every wall, a full radar, enemy health bars, and suppressed shooters on the minimap.

## Goal and non-goals

**Goal.** A client receives an enemy's state only while it could plausibly perceive that enemy —
sees it, hears it, or the game reveals it — and receives it *early enough* that nobody ever sees a
body pop in.

**Not a goal:**

- **Aimbots.** The client owns its view angles; no amount of culling stops an aimbot from aiming at
  an enemy that is visible. Culling makes an aimbot worse at finding targets, nothing more.
- **Perfect secrecy.** A body within hearing range has to be sent, because the audio graph pans
  and occludes footsteps from their positions. That is a residual leak inside the hearing radius
  and is accepted (decision D3).
- **Teammates.** Always sent: the minimap draws them and nothing about them is secret from their
  own side.

## Relevance: who is told about whom

Evaluated per (viewer, entity) pair on the server, at snapshot rate. An entity is **relevant** to a
viewer when any rule holds:

| # | Rule | Why |
|---|---|---|
| R1 | Same team, or the viewer itself | Friendlies are on the minimap; nothing to hide |
| R2 | Within **6 m** | No corner is tight enough to hide a body at that range for long, and melee lives there |
| R3 | **Line of sight**, conservatively: a clear segment from the viewer's eye to any of five points on the target's bounds (head, chest, feet, both shoulders), each expanded by the target's speed × the look-ahead | Seeing it |
| R4 | **Peek look-ahead**: R3 is also tested from the viewer's eye moved along its velocity by (RTT/2 + interpolation delay + one snapshot interval), and to the target moved likewise | Neither side may round a corner faster than the data arrives — this is what prevents pop-in |
| R5 | **Heard**: the target produced a sound the viewer can hear within the last 1.0 s — a footstep within 12 m (not crouched, not Dead Silence — see D4), gunfire within 40 m unsuppressed, a jump or landing within 12 m | The audio graph pans and occludes from the position. The radii are the game's own: S6.3's 12 m and the bots' `gunfireHearing` of 40 m |
| R6 | **Linger**: relevant at any time in the last 0.5 s | Stops flicker at the edge of a doorway and covers a lost snapshot |
| R7 | **Spectating**: a dead viewer in a one-life mode gets the union of its living teammates' relevant sets | The client picks which teammate to follow (`ClientMatch.spectatorTargetId`) and may switch at any frame |
| R8 | **Cheats on this seat** (`Cheat.NoClip`, free cam) | A server running cheats already gave the player everything |
| R9 | **Hurt by**: the target damaged the viewer within the last 0.5 s (not a sentry's round) | The hit-direction chevron and the death report's distance need the shooter's body, and the chevron gives its bearing away regardless. Added in phase 2 — see below |

And one rule that removes rather than adds: an entity holding `Cheat.Unseen` is **never** relevant
to anyone but itself. Today `writePlayer` sends its full state to every client like anybody else's
— `Unseen` only takes it out of `participating`, which is what bots read — so it is invisible to
bots and drawn by every human client.

**Bots** are entities like any other and are culled the same way; their own perception is
server-side and unaffected.

**Smoke** (`SmokeField.blocksSight`, which bot perception already uses) can be added to R3 as an
occluder. Left for phase 2: a silhouette at the edge of a smoke cloud is legitimately visible, and
the threshold needs measuring rather than guessing.

## Events

The same relevance applies to the event stream, which therefore becomes per recipient (encoded per
seat, or tagged by source entity and filtered — whichever measures cheaper):

- **`Fired`** from a relevant shooter: unchanged. From an irrelevant one: unsuppressed gunfire is
  audible, so R5 has usually made the shooter relevant already; a suppressed shot from an
  irrelevant shooter is sent **without its origin** (terminus only — the impact, the decal and the
  sound of the round arriving) or dropped (decision D2).
- **`Damage`**: always to the target and to the source. To anybody else only if either party is
  relevant to them.
- **`Footstep`, `Pose`**: only to viewers inside the hearing radius (that is R5 itself).
- **`Killed`**: unchanged — the killfeed is public.

## On the wire

Two ways to stop sending an entity, and the second is recommended (decision D1):

**A. Remove it.** The protocol already supports it: `SnapshotEncoder` lists removals, and the client
deletes the interpolator and, the next frame, the `RemoteActor` and its avatar. No protocol change.
But visibility changes many times a minute, and each return costs a skinned avatar rebuilt from the
character asset, an interpolation buffer started empty (a body that appears ~100 ms late), and a
hitch.

**B. Mark it dormant — recommended.** A new `EFlag.Dormant` bit. A dormant entity stays in the list
with its fields **frozen at their last relevant values** — never updated while dormant, so nothing
about it moves on the wire — and the client keeps the actor and its avatar but hides it and stops
interpolating it. When it wakes, the client **resets** its interpolation buffer and places it at
the new state, so it never slides across the map from where it was last seen. Costs a protocol
bump (28 at the time of writing; 27 carried the suppressor fix) and a few bytes per dormant entity per full snapshot; a delta for an unchanged dormant
entity is nothing.

Either way the entity list becomes **per recipient**. Today it is built once and shared; the encoder
is already per seat (it keeps per-client delta baselines), so the change is to build the list —
or the dormancy mask — per seat, which is a copy per seat of at most `MAX_PLAYERS` + bots records.

**Field minimisation**, phase 2: an enemy's exact `health` is a cheat's health bar. Send enemies
alive or dead only, and real health to self and teammates (decision D5).

## Client changes

- `NetClient` / `RemoteActor`: honour `Dormant` — hide, stop interpolating, reset on wake.
- `BotRenderer`: a hidden actor keeps its avatar (no dispose, no rebuild).
- Minimap: unchanged — friendlies from snapshots, enemies from pings and the UAV, both of which
  already have what they need.
- Audio: unchanged — footsteps still arrive as events, now only the audible ones.
- Spectator: unchanged — R7 makes sure the data is there.
- Prediction: unaffected. Players do not collide with each other, and hit registration is the
  server's rewind against its own state.

## Cost

Measured on this machine, 2026-10-04: `CollisionWorld.segmentClear` between 100,000 random pairs of
points at eye height on each map —

| Map | per ray | pairs with a clear line |
|---|---|---|
| FOUNDRY | 0.63 µs | 13% |
| DUNES | 0.47 µs | 10% |
| DEPOT | 0.48 µs | 20% |
| TESTBED | 0.51 µs | 42% |

The second column is the case for doing this at all: on the three real maps, four pairs in five
cannot see each other, so most enemies would be dormant most of the time.

Budget, worst case: 10 viewers × 10 enemies × 6 rays × 20 Hz = 12,000 rays a second ≈ **7 ms per
second per instance** here; allow 3–4× for Render's half CPU, and two instances — **roughly 5% of
the core**, before any of these:

- Stop at the first clear ray (most visible pairs need one).
- Line of sight is symmetric for the same pair of points: test each pair once.
- Skip teammates and R2's 6 m entirely — no rays.
- Evaluate at 10 Hz with R6's linger covering the gap.
- If it is ever needed: a coarse potentially-visible-set baked at boot in `MapBakery` (grid cell to
  grid cell), so most pairs are culled without a ray.

## Proving it

1. **Relevance rules as pure functions** with unit tests against the real map collision: a body
   behind a wall is not relevant, the same body one step into a doorway is, the peek look-ahead
   catches a body about to round a corner, the linger holds, a teammate always is.
2. **A leak audit in the skirmish harness**: every headless client records each enemy position it
   receives; the server records true line of sight with a stricter margin. Any received position
   the stricter test says was invisible *and* inaudible is a leak, and the run fails.
3. **A pop-in measurement**, the other half: the headless client counts enemies that become visible
   from its eye *before* they arrive non-dormant. Must be zero at 100 ms and at 200 ms of RTT.
4. **Cost**: the metrics line already reports per-instance step time; compare before and after on
   the skirmish harness with a full room.

## Phase 1, as built

`server/net/Relevance.ts` (the rules), `server/net/SeatView.ts` (each seat's list and its frozen
records), `MatchInstance.sendSnapshots` (per seat), `EFlag.Dormant` (protocol 28), and the client's
`NetClient` reset, `RemoteActor.dormant` and `BotRenderer`. Where it departs from the design above:

- **R7 moved into phase 1** (P1). Without it a dead spectator in Search & Destroy would have seen
  only what its own corpse could, and the spectator camera would have watched empty corridors.
- **R4 reaches sideways, not only along the velocity.** The first build extrapolated velocities and
  the audit found what that misses: a body standing still behind a corner that starts to move.
  Both ends are now also tested displaced across the line of sight by sprint speed × the
  look-ahead (or the body's own speed, if faster), and the head and the eye are measured as if
  standing, so a crouched body behind low cover is sent before it stands.
- **A hidden body is asked round the corner every other snapshot** (2026-12-16, server CPU). The
  sideways rays are 24 of the 31, and on Crownstone relevance was a quarter of the server tick.
  A body the last look found hidden gets them in turns, reaching one snapshot further to keep the
  warning as early; the direct and velocity rays are still cast every time. Replaying one recorded
  Crownstone match (8 bots, 2,590 snapshots) through the real code: a third fewer rays, late
  appearances 1.74% to 1.65% at 80 ms round trip, 2.52% to 2.35% at 200 ms, and 1.13% to 2.00% at
  0 ms. No hard misses at any of the three.
- **The feet are among the displaced points.** With head and chest alone, 34 of 40 late wakes on
  FOUNDRY were bodies that came into view feet-first — under a catwalk, past a ledge's lip.
- **Dormant records keep alive and death live.** The design froze everything; the HUD's alive strip
  counts living enemies from the alive flag, and a death is public in the killfeed anyway.
- **`Unseen` is now invisible to humans** (P2), not only to bots.

**Measured** with the skirmish harness's audit (`VisibilityAudit.ts`; every flow run reports it),
FOUNDRY, TDM, three headless players and ten bots, one 60 s match:

| Link | Enemy records sent dormant | Bodies coming into view | Late | Worst | Cost per seat-snapshot |
|---|---|---|---|---|---|
| none | 59% | 152 | 8 (5.3%) | 108 ms | 195 µs |
| 100 ms | 51% | 219 | 6 (2.7%) | 61 ms | 200 µs |
| 100 ±30 ms, 2% loss | 51% | 185 | 5 (2.7%) | 113 ms | 252 µs |

*Hard misses* — a body in plain view sent dormant — were **0** in every run. A *late* appearance is
a body that came into view having been relevant for less than the client draws behind the server,
so it appears on screen up to that much late; what is left is slivers (a foot, a shoulder) and
bodies moving between levels or faster than sprint. The flow fails above 15% (a look-ahead that has
stopped working makes nearly every appearance late) and on any hard miss.

**Cost**: ~0.2 ms per seat per snapshot on the development machine — at 20 Hz, ~4 ms a second per
human seat; a full live match of ten humans is ~40 ms a second here, roughly three to four times
that on Render's half CPU. Most of it is the hidden pairs, which test every ray before giving up;
the first optimisation if it ever matters is evaluating those at 10 Hz with a look-ahead one
snapshot longer.

## Phase 2, as built

Decisions E1–E4, taken by the human on 2026-10-04, each as recommended, revise this design:

- **E1 replaces R5's snapshot half (and D3).** Every sound event carries its own position, and the
  client places the sound from it, not from the body — so hearing a body is no reason to send it.
  Hearing filters the *events* only; it makes nobody relevant.
- **E2:** an enemy's footsteps, jumps and landings are sent within **12 m** (S6.3's radius, and the
  bots'). The client's footstep curve runs to 26 m, so steps between 12 and 26 m — at 9% down to
  4% of full level — are no longer heard.
- **E3 replaces D5.** An enemy's health already follows visibility: a dormant record freezes it
  where it was last seen, and the plate over a visible enemy shows what any player sees. What
  still leaked is `killerHealth` on every `Killed`; it goes to the victim only.
- **E4:** smoke as an occluder moves to phase 3.

**Part 1 — R9, the hurt-by rule.** Phase 1 broke the hit-direction chevron: `ClientMatch.bodyAt`
returns nothing for a dormant body, so a round from a shooter the player was not told about — a
wallbang, an eye line blocked where the muzzle's was not — hurt from nowhere, and the death report
lost the killer's distance. Now the instance hears `damage.dealt` and reveals the source to the
target's seat (`SeatView.reveal`) for the linger, so the next snapshot carries it awake; the client
waits up to `WAKE_WAIT_MS` (300 ms) for that snapshot before pointing the chevron or measuring the
distance (`client/net/WakeWait`), because the damage rides the event frame of its own tick and the
snapshot that wakes the shooter can be a snapshot interval behind it. A sentry's round reveals
nobody: its `sourceId` is the owner, who may be anywhere. The audit counts hits from a shooter the
seat had dormant, and fails the flow if one is still dormant in the next snapshot.

Measured on FOUNDRY, three headless players and ten bots, 120 s: 48 hits on players with no added
latency and 36 on the bad profile, **none** from a dormant shooter — bots do not shoot through
walls, so with them the case is rare, and R9 is there for the players who do. Late appearances
in these runs and two 60 s ones were 0–1.3% (phase 1's: 2.7–5.5%) — R9 lengthens the linger on
whoever is shooting, which may be part of it; the two were not measured apart. Hard misses: 0.
In the browser, a chevron for a shooter that woke 134 ms after its hit appeared on the frame it
woke, and chevrons for awake shooters appeared at once as before (43 of 43).

**Part 2 — sounds per seat.** The event stream is no longer one frame for everybody.
`EventCollector` still encodes each tick's events once, and records beside each its kind, the body
it is about, where, whether an enemy may hear it at all, and its byte range; `SeatEvents` decides,
per seat, which go out; the instance sends the shared frame to a seat that may have all of it, and
otherwise a frame of its own, copied range by range into that seat's own writer (never a shared
one — DEBUG.md's shared-writer bug). A footstep, jump or landing goes to: never its own body (the
client plays its own from prediction); always a teammate; an enemy only within 12 m on the ground
plane of where the seat listens (E2) — its body, or every living teammate for a dead S&D spectator
(R7) — and never a crouched or sliding step or a Dead Silence one (D4, the same predicate the bots'
hearing asks); never an `Unseen` body's; everything to a free cam. No protocol change: the frames
are the same format, with fewer events in them. Shots, hits and kills still go to everybody until
part 3.

The audit's test 2 for sounds decodes the frame each seat was actually sent and holds it against
every enemy sound of the tick, working out where the seat listens on its own: audible and not sent
is *missing*, sent and not audible is a *leak*, and the flow fails on either.

Measured, three headless players and ten bots, 120 s each:

| Run | Enemy sounds per player | Sent | Missing | Leaked |
|---|---|---|---|---|
| Kill Confirmed, no added latency | 5401 | 123 (2%) | 0 | 0 |
| Kill Confirmed, 100 ±30 ms, 2% loss | 5489 | 115 (2%) | 0 | 0 |
| Search & Destroy, dead spectators listening through teammates | 3355 | 93 (3%) | 0 | 0 |

So 97–98% of the enemy footsteps, jumps and landings that every client used to be sent no longer
leave the server. In the browser, on DUNES in Search & Destroy: teammates' steps still arrived from
up to 66 m, and no enemy step from beyond 12 m arrived; no errors.

**Part 3 — shots, hits and kills per seat (protocol 29).** The rule is that an event never places a
body the seat's own snapshot does not, unless the game makes the place public anyway:

- **A shot** goes whole when the seat fired it, has the shooter awake (`SeatView.awake`, the bodies
  its last snapshot sent awake), or the shot pings the minimap — an unsuppressed rifle's place is
  on every enemy's minimap by design. A **suppressed** shot from a body the seat does not have goes
  as `Ev.Impact` (D2): the terminus and the material, no shooter and no direction (the line back
  along a round's travel is the line to its muzzle). The client draws the spark, the decal and the
  click, with the spark facing the player, and plays no gunshot and no tracer.
- **A hit** goes to its target and its source, and to anybody else only if they have the *target*
  awake. The design said "either party"; but the hit is placed on its target, so the target is the
  body it would give away, and a seat that sees only the shooter learns nothing it needs from it.
- **A kill** goes to everybody — the feed is public — with `killerHealth` zeroed for all but the
  victim (E3).
- An `Unseen` body's suppressed shots are bare impacts to everybody; a free cam gets everything.

`EventCollector` encodes the two kinds that have a second form twice — the shot as its impact, the
kill without the health — into a frame of variants, and `frameFor` copies each event in the form
`SeatEvents` chose. The audit extends test 2 to them, again decoding each seat's real frame and
reading "awake" off the records its last snapshot carried rather than off `SeatView.awake`.

No weapon is suppressed out of the box, the bots fit nothing, and the flow harness's own clients
never pull a trigger — so a flow run sends no bare impacts at all, and `--suppressed` makes the
third client a seeker carrying a suppressor; the run fails if no suppressed shot went out as an
impact. Measured, 120 s each:

| Run | Other players' shots per player | Suppressed | As a bare impact | Hits between others | Sent | Missing | Leaked |
|---|---|---|---|---|---|---|---|
| Kill Confirmed, `--suppressed` | 5196 | 480 | 194 | 897 | 694 | 0 | 0 |
| Kill Confirmed, `--suppressed`, bad profile | 5664 | 540 | 207 | 899 | 758 | 0 | 0 |
| Kill Confirmed, default clients | 4938 | 0 | 0 | 990 | 750 | 0 | 0 |
| Search & Destroy | 600 | 0 | 0 | 287 | 173 | 0 | 0 |

So a fifth of the hits between other players — the ones on a body the seat could not see — no
longer leave the server, and a suppressed shooter nobody can see is a place the round hit, nothing
more. In the browser: 398 shots in the arena, the 3 from dormant shooters all unsuppressed; 186
hits between others, none on a dormant target; two kills of others with the killer's health zero,
and the player's own death with it (200, "HP LEFT" and 23 m on the death report); an `Impact`
through the client's sink emits the impact facing the player and no shot.

**Part 4 — the S&D bomb.** Carried, the bomb's place is its carrier's place, and `MsgS.Bomb` sent
it to every seat every snapshot: the attackers' carrier on every defender's wire, through any
wall. The client already drew no HUD arrow to a carried bomb for exactly that reason
(`MatchObjectives`), but the coordinates arrived regardless. Now `SeatChannels.sendBomb` gives a
seat that does not have the carrier awake the bomb where *its own snapshot* puts the carrier — the
dormant record, frozen where it was last seen (`SeatView.recordOf`), or the origin if it never was
— and the client hides a carried bomb whose carrier is dormant (`MatchObjectivesDeps.dormant`).
On the floor or planted the bomb is a public object, and goes as it is. No protocol change: the
message is the same, with a position the seat already had.

The audit's `observeBomb` holds every carried-bomb send against the seat's last snapshot: a carrier
it had dormant must not be placed anywhere but its record. Measured on Search & Destroy, 120 s:
3393 carried-bomb sends per player, 1561 with the carrier unseen; on the bad profile 2478 and
1353 — none placed the carrier. In the browser on DUNES: 929 frames with the bomb on a carrier the
player had dormant, never drawn, and in the place its frozen record holds; 90 on a carrier in view
(the sides had swapped), always drawn, on the carrier; 488 on the floor, always drawn.

### What is still on the wire

Phase 2 closes the channels the audit found. What a modified client is still sent, by design or
for now:

- **Everything inside 6 m (R2) and everything in view** — the point of the game; an aimbot is out
  of scope.
- **A teammate's everything** (R1), and a dead S&D spectator gets its living team's view (R7).
- **The 0.5 s linger and the look-ahead** (R4, R6): a body that has just gone behind a wall, or is
  about to come round one, is sent for that long. A cheat sees round a corner by about a draw
  delay — the price of no pop-in.
- **Enemy sounds within 12 m** (E2), each with its position: hearing is the game's rule, and the
  sound carries its place.
- **An unsuppressed shot's muzzle**, map-wide: the minimap pings it for every enemy by design.
- **A suppressed shot's impact**, map-wide (D2): where the round landed, not where it came from.
- **Grenades and other projectiles in flight** (`MsgS.Projectiles`) go to everybody; the first
  sample of a throw is near the thrower. Not culled: it needs a look-ahead of its own.
- **Kill-feed lines**, public; and the HUD's "PLANT IN PROGRESS" to the defenders, which says that
  a plant is running but not where.
- **Smoke does not hide anything yet** (E4, phase 3).

### Phase 2, measured whole

Every mode once, with every audit on and `--suppressed`, three headless players and ten bots,
120 s, no added latency — and Search & Destroy again on the bad profile (100 ±30 ms, 2% loss).
Counts are per player.

| Mode, map | Hard misses | Late | Enemy sounds sent | Suppressed shots → impacts | Hits between others sent | Carried bomb, carrier unseen | Missing / leaked | Event bytes kept off the wire |
|---|---|---|---|---|---|---|---|---|
| TDM, FOUNDRY | 0 | 3.9% | 204 of 5179 | 644 → 166 | 696 of 928 | — | 0 / 0 | 32% |
| Domination, DUNES | 0 | 3.5% | 165 of 5161 | 374 → 81 | 414 of 778 | — | 0 / 0 | 40% |
| Kill Confirmed, DEPOT | 0 | 1.3% | 108 of 5353 | 504 → 195 | 704 of 919 | — | 0 / 0 | 33% |
| Free-for-all, FOUNDRY | 0 | 2.5% | 499 of 6686 | 636 → 372 | 271 of 532 | — | 0 / 0 | 50% |
| Search & Destroy, DUNES | 0 | 0.0% | 1 of 3140 | none fired | 124 of 254 | 1508 of 2262 | 0 / 0 | 59% |
| Search & Destroy, DUNES, bad profile | 0 | 10.5% (2 of 19) | 30 of 3134 | 234 → 234 | 218 of 365 | 1453 of 2247 | 0 / 0 | 49% |

Every flow passed. R9: 0 shooters still dormant after a hit in every run. In the S&D run with no
added latency the seeker never fired a suppressed shot — a one-life round can end before it finds
anybody — and the harness says so as a warning rather than failing a quiet match; the bad-profile
run is the one that exercised D2 there. Its 10.5% late is two bodies of nineteen coming into view.

**Cost.** Culling stayed at 195–264 µs per seat per snapshot, as in phase 1. Cutting the event
stream adds 6–8 µs per seat per tick — at 60 Hz, about 0.4 ms a second per player, a tenth of what
culling costs. Both are on the server's `metrics` line every thirty seconds, per instance:
`relevanceMs` and `eventCutMs` (DEPLOY.md, *Security checklist*).

## Phases

1. **Entities — built.** Per-recipient relevance (R1–R4, R6, R7, R8, `Unseen`), `EFlag.Dormant`,
   the client honouring it. Protocol 28. Tests 1, 3 and 4.
2. **Events and the rest — built.** R9; sounds by hearing (E1, E2, D4); shots, hits and kills per
   seat (D2, E3; protocol 29); the S&D bomb's carrier. Test 2.
3. **Smoke** as an occluder (E4), and only if the cost asks for it, the baked visibility set.

## Decisions

All taken by the human on 2026-10-04, each as recommended — D1–D5 with the design, E1–E4 before
phase 2 was built. They are binding on the build.

| | Question | Decided |
|---|---|---|
| D1 | Remove culled entities, or mark them dormant? | **Dormant** — no avatar rebuilds, no pop-in from an empty buffer |
| D2 | A suppressed shot from a body nobody can see: send the terminus only, or nothing? | **Terminus only** — the impact and the decal are real, and they reveal nothing the victim's damage event does not |
| D3 | Accept that bodies within hearing range are sent? | **Yes** — the alternative is silent footsteps, which is a different game |
| D4 | Crouch-walking and Dead Silence are silent to bots today but their footsteps reach every human. Make them silent to humans too (not sent to enemies)? | **Yes** — it is what the perk says it does, and it removes a leak |
| D5 | Hide an enemy's exact health from the other team? | **Yes**, phase 2 — alive or dead only. *Revised by E3* |
| E1 | Make a body relevant because it can be heard (R5), or filter only the sound events? | **Events only** — each carries its own position. *Revises D3* |
| E2 | An enemy's footsteps, jumps and landings: within 12 m, or the client's 26 m curve? | **12 m** — the game's rule and the bots' |
| E3 | Hide an enemy's health altogether (the plate over a visible enemy goes), or let it follow visibility? | **Follow visibility**, and `killerHealth` to the victim only. *Revises D5* |
| E4 | Smoke as an occluder in phase 2? | **No** — phase 3; the server cannot foresee a cloud thinning, so bodies would pop out of it |
