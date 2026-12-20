# Architecture

```mermaid
flowchart LR
    UI[HTML controls] --> App
    App -->|init / settings / pause / overlays| Worker
    subgraph CPU Web Worker
        Worker --> Simulation
        Simulation --> SoA[Read state / next state]
        Simulation --> Navigation[Shared flow fields]
        Simulation --> Grid[Uniform spatial grid]
        Simulation --> Steering[Local avoidance]
    end
    Worker -->|transfer snapshot| Timeline[Two-snapshot timeline]
    Timeline -->|recycle buffer| Worker
    Timeline -->|interpolation| Renderer
    Worker -->|requested overlay data| App
    App -->|enabled layers| Renderer
    subgraph Native WebGPU
        Renderer --> Culling[Frustum + projected-size LOD]
        Culling --> Instances[Compacted instance buffers]
        Instances --> Human[WGSL procedural joint animation]
        Instances --> Shadow[Contact shadow quads]
        Renderer --> Environment[Ground + buildings + obstacles]
    end
```

## Source boundaries

| Path | Responsibility |
| --- | --- |
| `src/types.ts` | Data-only protocol and binary snapshot contract |
| `src/app/App.ts` | Lifecycle, worker orchestration, render loop, visibility, benchmark |
| `src/app/SnapshotTimeline.ts` | Exactly two retained snapshots and recycling ownership |
| `src/app/Controls.ts`, `StatsPanel.ts` | Accessible DOM controls and measured telemetry |
| `src/app/CrossingPanel.ts` | Manual observations, comparison, directional demand controls and CSV export |
| `src/simulation/` | Deterministic numeric core, spatial grid, steering, navigation, worker |
| `src/scenarios/` | Declarative scene bounds, obstacles, spawns and destinations |
| `src/simulation/TrafficSignal.ts` | Interlocked pedestrian, east–west and north–south signals, including manual requests |
| `src/simulation/CrossingCounter.ts` | Directional counts at each Shibuya crossing between successive pedestrian greens |
| `src/simulation/PortalTripDemand.ts` | Seeded trip purposes and destination sampling with directional demand weights |
| `src/renderer/Camera.ts`, `src/app/crossingGuides.ts` | Fixed Shibuya view and projection of counting lines onto the image |
| `src/simulation/VehicleTraffic.ts` | Through-lane car following, stopping distances and pedestrian clearance |
| `src/simulation/VehiclePath.ts` | Distance and heading along each curved vehicle route |
| `src/renderer/RoadMarkings.ts` | Split mapped asphalt faces along lane paint, stop bars and pavement boundaries |
| `src/simulation/ScrambleGeometry.ts` | Shared sidewalk/zebra surface, curb limits and tangential boundary sliding |
| `src/simulation/UrbanGeometry.ts` | Indexed polygon boundaries, holes, swept movement and curb-normal braking |
| `src/renderer/ScrambleEnvironment.ts` | Pedestrian and vehicle signal fixtures, stop lines and synthetic crossing scenery |
| `src/renderer/UrbanMesh.ts` | Version-checked binary loading, CPU cache and mesh merging |
| `scripts/import-plateau.py` | Pinned CityGML extraction, projection, triangulation and geometry validation |
| `data/shibuya/layout.json` | Calibrated crosswalks, plaza corrections, signals, spawn zones and destinations |
| `src/renderer/` | WebGPU resource ownership, camera, mesh generation, LOD and culling |
| `src/shaders/` | WGSL environment, human and contact-shadow rendering |
| `src/tests/` | Determinism, numerical constraints, navigation and buffer contracts |
| `scripts/benchmark.ts` | Repeatable CPU-only workload comparison |

## Time and ownership

Simulation advances by exactly `1/30` seconds. Simulation speed changes how quickly fixed ticks are scheduled, not the integrator step size. Catch-up is bounded, so sustained overload slows simulated wall-clock progress rather than causing an unbounded task queue. A paused or hidden document does not accumulate missed work.

The worker owns the mutable SoA state. The main thread never accesses it. Snapshots are tightly packed Float32 arrays; transfer relinquishes the sending side's ArrayBuffer ownership. The main thread retains previous/current states and returns the older buffer when a new state arrives. Reset increments a generation counter, so results from a prior population or scenario cannot be interpreted with the new layout.

Rendering interpolates between received positions using a common timestamp. Heading follows the shortest angular path. In vehicle scenes the renderer uses both streams' current positions directly if a step was missed, a signal indication changed, or a pedestrian or vehicle slot changed lives. This keeps the displayed trajectories within the intervals checked by the simulation.

## Rain

`rain` is a live simulation setting shared by all scenarios. The app can change the lighting and show umbrellas on a paused frame. The worker applies the new spacing at the next step. Both use `UMBRELLA_RADIUS` in metres. Steering uses the canopy diameter for personal space except when clearing the road. Body contacts, navigation, vehicle checks and portal widths still use physical dimensions.

`scene.wgsl` defines the common 144-byte scene uniform. Its last four floats carry the rain flag, interpolated simulation time, brightness and pixel size at unit depth. Each human LOD includes the umbrella after the dry index range, so it shares the hand pose, selection ID and opacity without adding per-person data to snapshots. Rain adds one depth-tested draw of transparent streaks with writes disabled for depth and picking. The ground shader uses the same clock for ripples.

## Shibuya intersection signals

Shibuya is the default scene, with 1,000 people. `Scenario.urbanMap` contains unioned sidewalk and walkable polygons with holes; buildings and traffic islands are excluded. `Scenario.scramble` contains five crosswalk segments and explicit signal directions. The importer builds both painted crossings and the navigable union from the same calibrated layout. Navigation uses a 0.75m grid within the 250m simulation bounds; the background covers 500m. The legacy synthetic crossing remains a regression fixture and uses `roadHalfWidth`.

The controller has three independently reported signals. Its automatic sequence follows the 140-second cycle observed at Shibuya Station at about 18:00 on 25 August 2020. Each row gives the three timed intervals for one service. All pedestrian and vehicle heads show red during clearance. [Field observation](https://www.shingou-saikuru.com/2019/01/shibuya-sta.html) · [Shibuya signal-control study](https://www.jstage.jst.go.jp/article/pjsai/JSAI2022/0/JSAI2022_3N3GS1003/_pdf/-char/ja)

| Service | Green | Warning | All-red |
| --- | --- | --- | --- |
| All five pedestrian crossings | 37 s | 10 s flashing green | 4 s |
| East–west vehicles | 44 s | 3 s amber | 3 s |
| North–south vehicles | 33 s | 3 s amber | 3 s |

Starting with pedestrian green at 0 s, the east–west signal turns green at 51 s, the north–south signal at 101 s, and the next pedestrian green starts at 140 s. These times hold at every level of junction occupancy. Manual controls request a continuous green for the selected service or an all-red hold. Changing the request during a warning or clearance preserves those intervals. Simulation time governs timing and flashing, including pause and playback speed.

The four through routes follow the bends of their respective carriageways and pass on either side of the station-side island. Arc length along each route determines speed, headway and distance to the stop line. Vehicle headings blend across adjacent segments. The pedestrian clearance check includes the rotating corners of the vehicle at each bend. Each driver has a seeded cruising speed of 20–30 km/h and adjusts speed for the vehicle ahead. At the start of amber, distance to the stop line and safe stopping distance determine which cars can stop and which need to pass. Red bars crossing the stop line. On green, an entering vehicle waits at the stop line while a vehicle from the crossing direction still occupies the junction. Before entry, the driver also checks for room to clear the far edge of the junction. For a pedestrian blocking this lane, the check reserves a car length and the 2 m standstill gap for each car ahead that would queue behind the obstruction. On pedestrian green, a walker on the sidewalk yields at a marking that a committed car still has to traverse. The last committed car on each lane determines which markings it has yet to clear. Other markings open independently and people already in the road continue walking. Each vehicle yields to pedestrians in its own path, including after entry. Each tick checks proposed pedestrian movement against current car bodies, then limits car travel using accepted pedestrian sweeps. New cars and replacement pedestrians also check their starting locations. [Japan’s Road Traffic Act Enforcement Order, Articles 2–3](https://laws.e-gov.go.jp/law/335CO0000000270)

Both walking models seed the north and southeast starting zones near the two ends of the diagonal. The northwest and these two zones expand within their own sidewalk polygons. For trips between the two banks of the diagonal, `PortalTripDemand` triples the destination weight within the chosen trip purpose. This applies at initialization and after a portal replacement.

`CrosswalkFlow` follows the destination field to identify the next marked crossing. Across its width it samples parallel paths that connect the two sidewalks and leave enough room for a walker. An approaching pedestrian chooses a lateral position for the crossing and its destination curb. Ordinary approaches stay on the sidewalk until the chosen marking. A pedestrian already on another marking waits to pick the next crossing track. One-way flows can use the whole available width. When streams meet, each increasingly favors its right-hand side according to the number of walkers approaching from the opposite direction. Local avoidance can move a walker up to 0.8 m past the edge of the marked crossing. On steady green, Enhanced can choose two temporary waypoints for a detour on the mapped junction surface. At the curb, a solo walker near either edge can choose a route outside the marking from the start. The comparison includes the onward path from the landing, with individual weights for congestion and unmarked road. It waits for any lingering vehicle to clear. A seeded fifth of walkers consider a bend around mid-crossing congestion. A crowded exit or the last six seconds of green prompts walkers to compare alternative landings on the same sidewalk. They score the distance, lateral shift and crowd along the route, checking that the destination remains reachable. A landing can lie past the queue. Both the planner and movement step check body clearance and vehicle sweeps. A walker already outside the markings can switch from a blocked detour to guidance back to the sidewalk. Pedestrian occupancy includes the entire detour surface. With avoidance enabled, all four Enhanced crossing modes check neighboring steps on both sides of the curb during steady green. A walker clearing the road takes priority. [Route selection](../src/simulation/CrossingDetours.ts)

Flashing green and red close the crossing to new pedestrians. At the first flashing step, the simulator projects each walker's position onto their crossing axis in the direction of travel. A walker at or beyond 20% of the selected curb-to-curb track commits to the far landing and runs toward it through red. When the ordinary crossing no longer gives an Enhanced runner a direct route to that landing, a body-clear, vehicle-free segment across the bounded junction is available for clearance. Running targets up to 2.1 times preferred speed, with the raised target capped at 3.2 m/s. Walkers below the threshold choose the nearest reachable sidewalk with a pace increase of up to 25%, capped at 2.8 m/s. Both rules preserve an already higher preferred speed and use the normal acceleration limit. A zero walking speed keeps the person in place. A car whose path meets that pedestrian must yield even on green. The pedestrian keeps their trip destination and commits to clearing the road even if green resumes. If progress stalls at a crowded curb, the walker compares the crowd along visible approaches to other landing points on the same sidewalk, within 12 m of the current landing. When a direct approach is blocked by the terminal island or a vehicle, clearance can search the bounded road surface for an intermediate waypoint. The walker follows the next reachable leg and retains the landing across signal changes. A waiting pedestrian steps back or sideways when a nearby, visible walker needs to pass them to reach their landing. If the first row cannot make space, walkers farther back on that approach also yield. In Enhanced, the clearance controller also records actual progress and steps rejected by a car. If a walker stalls, it compares estimated travel times through the crowd, including a first stride inland. A faster route may initially lead away from the curb and land up to 21 m along the same bank. When a stopped vehicle cuts off the remaining routes on a marked crossing, both walking models search the mapped junction surface for a way to clear the road. A walker who has already chosen a bank keeps that destination. The signal counts crossers until their whole body clears the curb.

On landing across the road, a pedestrian continues through the selected gap or takes a short sidewalk leg toward the original destination. If that leg becomes blocked, ordinary navigation resumes. A nearby destination or the next crossing can take over immediately. Companions separated by the signal continue their trips. [Landing guidance](../src/simulation/CrosswalkFlow.ts)

On the sidewalk, a pedestrian approaching a closed crossing decelerates and holds their place at the curb, behind a visible waiter bound for the same crossing from the same side, or at their assigned forecourt waiting place. The `SignalQueue` records the crossing and direction of travel. On the mapped Shibuya sidewalks, `SignalWaitingSpace` periodically checks the density around settled walkers during solid red. With social avoidance enabled, a walker may move toward a nearby vacant position with fewer neighbors and a body-width sidewalk path back to the same crossing mouth. Candidates stay within 7 m of the initial waiting position and at most 5 m farther from the curb. Walkers still count as waiting while repositioning. On Enhanced signal approaches and in closed queues, avoidance starts in the walker’s own grid cell, then checks edge-adjacent and diagonal cells within the existing neighbor budget. A waiting walker keeps their body heading, gives neighbors 6 cm beyond their combined body radii in Enhanced, and yields to pedestrians clearing the road or a doorway. When the pedestrian signal turns green, they resume the original crossing route. A forecourt walker follows the verified sidewalk path to their waiting place. A curb counts as the planned crossing mouth when its nearest landing on the departure side lies within the remaining perpendicular clearance to the stop line plus 1.6 m. At other curbs, including on trips that stay on the same bank, the walker checks the local flow field for a way forward on the sidewalk. The waiting count includes approaching walkers whose route calls for a crossing and who have reached its curb braking zone, as well as people holding a place in the queue.

The worker sends the confirmed `SignalState` (requested mode, three actual indications, remaining time, waiting and crossing counts) as snapshot metadata. Settings can publish a same-step snapshot while paused; exhausted pools mark a pending update and publish when a recycled buffer arrives. The UI and GPU signal lamps use this confirmed state. Lamps are vertex material IDs driven by the existing scene uniform, with no additional draw call or per-change geometry creation.

## Comparing Shibuya crossing flows

The `live` camera holds a 16:9 perspective with a 22.365° vertical field of view. The pose and lens approximate the [FNN camera](https://www.youtube.com/watch?v=dfVK7ld38Ys) using visible crossing corners. The [projection test](../src/tests/camera.test.ts) checks a separate road marking. The app projects each counting line through the same view-projection matrix and shows an arrow for the forward direction. The west counting line falls outside this frame.

The worker runs `CrossingCounter` after every Shibuya step, even when several steps share a snapshot or all buffers are in use. It intersects the pedestrian's ground trajectory between consecutive positions with a line across the full marked width at the midpoint. Each pedestrian slot and trip generation counts once per marking per cycle, in the first direction crossed. Replacement clears the slot's record and skips the jump between portals. A detour outside the line contributes no passage.

The first steady pedestrian green starts cycle 1. Each subsequent green onset saves the previous start step and totals in `previous`, clears the running counts and records the new `startStep`. Flashing and red still count late passages. An initial vehicle or all-red hold leaves `cycle` at zero. Manual holds can extend a cycle indefinitely. A signal change while paused can start a cycle at the same step without counting the last movement again.

`CrossingPanel` loads the YouTube player on request. The panel compares the selected partial, completed or fitted cycle with observations, reporting simulated minus observed counts and the mean absolute difference across matched directions. A blank entry omits a direction. An explicit manual zero counts as an observation. The CSV records applied weights, the source and, for video estimates, the observed time interval. Manual edits detach video provenance.

`CameraSource` requests a single browser tab without audio, or opens a local video via a temporary blob URL. The dedicated FNN player uses a centered 16:9 picture. Capture starts only on user action. At most one resized frame is in flight. `DetectionWorker` reads the three pedestrian signals and runs the bundled YOLOX-Tiny model in ONNX Runtime Web (single-threaded WASM). It processes four 208-pixel crops as a single tensor. Once the first 55 seconds of an active cycle have elapsed, red frames at least 0.30 s apart add two four-crop tensors for seven curbs. An overlap check across these crops and a separate tracker isolate stopped pedestrians from the crossing counters. The worker sends the bitmap back to the preview for disposal. Stopping releases the shared track, file URL and worker. No video or pedestrian identities are persisted.

`Observation` tracks box feet through each finite counting line in video time. It uses short-lived IDs and minimum-cost assignment based on predicted positions and apparent height. Low-score detections can maintain continuity. A track normally requires three sightings and a peak score of at least 0.04. At East, four sightings with a peak of 0.02 also suffice once passage is verified. At Diagonal, `DiagonalMotion` compares the last two grayscale crops. The tracker defers crossings that contradict local image motion and suppresses repeated co-moving head or foot positions across two tracks. A crossing also requires the box centre to advance along the crossing in the direction indicated by the feet. It discards incomplete cycles, seeks, long gaps and frozen video. Single-lamp readings can keep recent evidence alive while waiting for a transition or during flashing. Weak cyan pairs count only within three pixels of a calibrated walk bulb. Only agreement between at least two lamps can establish a transition. The first confirmed red-to-green edge starts recording. At the next edge, directions without repeated visible stripes during red or fewer than two passages remain unmeasured. The west line is outside the FNN image. The video clock never drives the live simulation clock. [First FNN comparison](results/shibuya-fnn-counts.md) · [Occlusion and duplicate tracking](results/shibuya-fnn-10h-counts.md)

`PassageQuality` keeps directional sums. Closely spaced, intermittent or weak tracks contribute a bounded estimate of missed passages. The correction is damped by sample size and directional share. The cycle carries raw counts, estimates and a confidence score reflecting crowding, evidence strength, sample size, correction size, cadence and signal delay. [Noon validation](results/shibuya-fnn-noon-counts.md)

[StreetSurvey](../src/observation/Survey.ts) measures the first 55 s of movement around each visible crossing centre and the final 15 s of sampled red. The [ground projection](../src/observation/ground.ts) shares the fixed camera with the renderer. Separate local origins align the filmed and mapped markings. Curb coordinates normalize the width and retain metric depth. Only the latest completed survey is displayed, even if its counts cannot drive a fit. Anonymous path fragments, closest approaches and 12-cell distributions stay in memory. [SurveyWorker](../src/observation/SurveyWorker.ts) replays one Auto cycle independently of both the live worker and the fitter. It samples walkers with opacity ≥0.5 every eight ticks for movement and every fifteen ticks near the end of red. Slot generations delimit distinct lives. Changing configuration or leaving Live cam cancels a pending replay. [Rain comparison](results/shibuya-street-survey.md)

For a close pass, two stable tracks contribute one lateral speed over a local window around closest approach. A minimum distance of 0.40 m and an interpolation residual check limit mismatches. The original distance sample remains available. Depth uses half-metre histograms of the recent median stop position. [Visibility checks](../src/observation/visibility.ts) flag feet behind a foreground detection or behind a modelled body or canopy on the camera ray. The panel shows the full and screened depth distributions through their means and 1D Wasserstein distances. A missing sample leaves the metric undefined. [Afternoon validation](results/shibuya-passing-depth.md)

`LiveObservation` can submit a measured cycle to `FitWorker`. Each trial uses a fresh seeded `Simulation` and `CrossingCounter` through the first 4,200 steps. A direction must be observed with confidence ≥0.30 for a proposal. Confidence scales both the step and the weight in mean absolute error. Only manually edited rows receive unit weight by default. The comparison table retains the unweighted mean over all measured directions. At most four trials are scored on the same directions and only a strict improvement restarts the displayed simulation. The winning full-cycle totals remain available under Fit result across the restart. While a job runs, the latest valid observation can wait for its completion. Manual edits, setting changes and cancellation invalidate pending results. The auxiliary workers do not own any buffers from the main simulation.

`SimulationConfig.crossingWeights` and the two count arrays follow [layout order](../data/shibuya/layout.json) — west, south, east, north and diagonal, each with `from` → `to` followed by the reverse. Applying weights restarts the simulation with the same seed. For each initial and replacement trip, `PortalTripDemand` multiplies the existing destination weight by the directional factors along the route with the fewest crossings between the two sidewalks. Each factor ranges from 0 to 5 and defaults to 1. If all eligible weights become zero, the original draw applies. Navigation and congestion still determine which lines people actually cross.

## Storefront entrances

Shibuya uses the same ground-floor facade positions and widths for its 50 rendered storefronts and their walking lanes. At wide openings people entering a building approach the outer lanes, and those emerging use the middle lanes. Pedestrians rejoin ordinary steering once their body has cleared the facade and the public sidewalk is reachable. The choice of a new pedestrian’s exit also takes account of slow-moving people directly outside the opening. A walker blocked while joining a lane on the sidewalk can release their place and approach again. Replacements still enter the scene only after another pedestrian has walked through a different portal.

An empty storefront leaves the sidewalk route open. When a visible pedestrian is moving through the opening, another walker whose path intersects theirs can step aside. A pedestrian committed to a doorway keeps shoulder clearance during the merge. Between ordinary sidewalk walkers the collision check uses the physical body radii. Passage queues track the leader's trip generation so a new person reusing a slot cannot block the previous queue.

On an urban sidewalk, each walker checks for a slower or opposing pedestrian ahead every half second. They compare the straight route with short paths up to 3.5 m to either side of its bearing. Each candidate must fit on the sidewalk at the walker's body width. The walker follows a clear path for a few steps and then reassesses. Signal and doorway movements take precedence.

The default Shibuya scene has ten street gateways along the two sidewalks of five outward streets. Each trip draws a purpose from the person ID, trip generation and scenario seed. The scenario assumes 50% through traffic, 25% shopping and 25% departures from a shop to a street. Feasible street-to-street trips connect different directions. The north-only control substitutes an interior origin for a through trip. A replacement prefers an available origin matching its purpose; if none is available it may emerge elsewhere. The four layout variants share the same initial placement constraints.

Shibuya enables `SidewalkStallRecovery` by default. It follows individuals across simulation steps and groups nearby walkers who have stayed within a small area. Each member receives a temporary sidewalk waypoint. Selection accounts for the person's body width, the local population and the waypoints already assigned to other people. The ordinary movement step walks the person toward the waypoint and then resumes the original trip. Only an actual portal exit counts as an arrival.

During dispersal, doorway clearance checks every neighbor within physical reach for sidewalk walkers in the same grid cell and the eight surrounding cells. This lets a nearby walker take a safe step even when the broad-phase search encounters more than 128 people. The active cells follow the people who still have a refuge assignment.

For historical comparisons, Shibuya can instead run a `PortalDeadlockRecovery` controller for each destination in the map’s portal list. Each independently reviews nearby walkers bound for that destination once per simulation second. It observes the 12 m around a storefront’s facade or a street exit’s public-side mouth. It tracks progress toward accessible lanes and counts completed trips through the portal. It intervenes when several walkers stop gaining ground and admissions stop, or when a group near the front is persistently left behind while others pass.

At a storefront the controller admits a limited number of shoppers to each lane. They may approach either admission bank. At a street exit each walker keeps the lane assigned to their trip. During a blockage, the controller holds back walkers at least 5 m from their lane mouth if they were outside the initially stalled group. People at the front and those already blocked can close gaps under ordinary steering, subject to the passage’s existing lane reservations and headway.

The controller uses the mapped emergence lanes to leave room for people coming the other way. It can ask a walker blocking the approach to step aside on the sidewalk. Crossing clearance, speed limits and the existing movement constraints still apply. The controller releases its orders when the original blockage clears or no one completes the passage for 20 seconds. Other destinations can continue their own interventions.

## Snapshot ABI

Shibuya snapshots include `crossingCounts` as structured-cloned metadata. The worker owns the running totals. The app reads the latest accepted snapshot, including updates at the same step. Only the packed pedestrian and vehicle buffer transfers ownership and returns to the pool. Reinitialization clears the totals and starts a new snapshot generation.

The optional `overlays` message carries the simulation generation, step and requested layer data. The worker publishes the forecourt waypoint network, the waypoint pairs for active road detours and sidewalk clearance, the neighbor search grid layout, and the latest influence map on request, including while paused. The influence map covers the full Shibuya scenario. Its 1.6 m cells record smoothed pedestrian density in people/m² and the x and z components of pedestrian flux, even while the overlay is hidden. Forecourt routing, queue placement, crosswalk entry and road detours use local measurements. With Waypoints enabled, a change in the active routes sends the current pairs in travel order, packed as four Float32 coordinates (x₁, z₁, x₂, z₂) per route. During clearance each pair spans the checked leg from its planning position to the next bend or landing. A temporary stop is encoded with two identical endpoints and drawn as a single marker. Landing removes the pair. An empty array clears the crossing markers. New density samples update the influence layer when requested. The worker retains its field when it sends the values by structured clone. The crowd snapshot buffer pool handles movement snapshots. A reset discards the previous generation's overlay data. [Worker protocol](../src/types.ts) · [Rendering](../src/renderer/NavigationOverlays.ts)

Each pedestrian slot occupies **16 Float32 values / 64 bytes**.

| Float offset | Value |
| --- | --- |
| 0, 1 | Ground-plane position x, z |
| 2 | Heading in radians; 0 faces +z |
| 3 | Actual movement speed, metres/second |
| 4 | Continuous animation phase |
| 5 | Appearance ID |
| 6 | Body scale |
| 7 | Signed shoulder turn before a close pass (−1 to 1). Positive draws the left shoulder back. |
| 8, 9, 10 | Clothing tint RGB |
| 11 | Life generation, incremented when a slot is reused for a new trip |
| 12 | Visibility through the entrance or exit passage (0–1) |
| 13 | Head yaw relative to the body heading, in radians. The pedestrian mesh and first-person gaze marker use the same interpolated angle. |
| 14 | Signed shoulder reaction to contact (−1 to 1). Positive values lean toward the model's local +X axis. |
| 15 | Selfie pose (0–1), interpolated with the hand and handset. |

The same buffer carries `vehicleCapacity` vehicle slots after the `count` pedestrian slots. Each occupies **5 Float32 values / 20 bytes** and stores x, z, heading, life and speed in m/s, in that order. A zero life marks an empty slot. An active slot receives a new life when it is reused. Scenarios without traffic have zero vehicle slots.

This is a CPU transfer format. The renderer repacks visible instances into four 16-byte lanes. The second component of the fourth lane holds the interpolated shoulder turn. In LOD debug mode the renderer supplies the level's color in the clothing tint fields. No per-agent GPU resources or draw calls are created.

## Attention and encounters

`PedestrianAttention` seeds each life's gaze and familiarity independently of trip generation. A curb wait schedules its next glance in simulation seconds. The pedestrian can look toward a crossing, its signal or a passing walker. A staggered route check permits a brief slowdown when two walkable directions around an obstruction have comparable remaining cost to the same destination. The head can turn while the body stands still.

In first person, the camera follows the eye position and eases toward the body heading. A red ring on the horizon shows the bearing obtained by adding the interpolated head yaw to the body heading. When that bearing falls outside the visible scene or behind the controls on the left, the ring moves to the edge and an arrow points toward the gaze. [Camera](../src/renderer/Camera.ts) · [Controls](../src/app/Controls.ts)

`Steering` scores continuing, passing on either side and yielding using nearby walkers' projected closest approaches. It tests the preferred maneuver against the walkable surface and carries the choice across ticks. A mild contact with sufficient measured closing speed produces a brief torso roll. The response rearms after leaving the contact cluster. Doorway movement, signal restrictions and final geometry constraints retain priority. A replacement pedestrian starts with fresh attention and encounter state.

The Shibuya presets cast runners, photographers and companions from existing trips with a separate seeded random stream. Both walking models use the same initial cast. The enhanced model guides companions toward a comfortable side-by-side spacing on compatible crossing tracks. It uses finite-horizon velocity obstacles and ORCA half-planes during free movement on an active green crossing approach or track. The solver selects the next velocity within the speed and acceleration discs, with bounded relaxation when the constraints conflict. A photographer committed to stopping leaves the avoidance correction to the passer. Enhanced scores reachable curb landings from the current position, including on release from a red queue. It accounts for the distance to the curb, the number already assigned to each track and the width used by the opposing direction. Density-guided entry, enabled by default, adds sampled density and opposing flow to this choice. On red, the waiting-place search favors open space near the departure side of the curb and leaves room at the opposite side for arrivals. See the [algorithm notes](algorithms.html) and [1,000-person comparison](results/shibuya-crossing-behavior.md).

During reciprocal avoidance, the predictor and ORCA solver use the same clearance for each pair. A walker can accept a closer pass when both measured and intended motion clear the other body. The margin depends on local crossing density and a seeded preference for the current life. An intersecting trajectory, a fixed activity or a pedestrian clearing the road keeps the regular margin.

Approaching walkers with velocity dot product below −0.5 m²/s² use a shared 2.25 second horizon for reciprocal constraints unless overlapping. Individual horizons still rank neighbours. For umbrella users, reciprocal avoidance approaches the preferred velocity with a 0.20 s response time instead of 0.30 s. Follow footsteps uses the larger of the body and umbrella radii as the normal lateral distance per second. On rainy Follow footsteps crossings, the largest predicted shortfall below 1.5 umbrella diameters guides a sidestep on the current passing side. The extra preference is capped at half the preferred speed before the solver runs. At red, Enhanced walkers with 2–8 neighbours within 1.6 m and a landing within 4 m across the full mouth can close a short gap or vacate the arriving side when the path has space for their body and umbrella. From 1 to under 1.6 m behind a departure landing they check for a short 0.8 m step that gains at least 0.6 m. [Counterflow measurements](results/shibuya-passing-update.md) · [Waiting positions](results/shibuya-waiting-update.md)

Up to 0.55 s before a close pass, the walker starts drawing the near shoulder back. The torso turns up to 0.40 rad while the head keeps its own gaze. The arm swing narrows and stride shortens by up to 16%. The worker advances animation phase faster for the shorter stride, and the shader and first-person camera apply the same stride reduction to pelvis travel. The pose eases back after the encounter and resets on slot replacement. [Encounter state](../src/simulation/EncounterState.ts) · [Human shader](../src/shaders/human.wgsl) · [Eye pose](../src/renderer/InstanceBuffer.ts)

## Extension points

- Replace `Simulation` behind the worker protocol with Rust/WASM without changing the UI or renderer.
- Replace flow fields with a navigation provider using NavMesh or hierarchical planning.
- Replace procedural joints with baked animation textures or storage-buffer palettes. Keep per-instance speed, appearance, phase and pose signals.
- Move frustum/LOD selection and instance compaction to a compute pipeline. Retain the CPU path for devices without the required features or limits.
- Add optional GPU timestamp queries only after checking adapter features and explicitly requesting them. Keep CPU and GPU time labels separate.

## Rendering resource lifetime

Meshes, instance capacity, uniforms, bind groups and pipelines are long-lived. Scenario changes rebuild static environment geometry. For Shibuya, asynchronous loading validates byte lengths, SHA-256, vertex normals, index bounds, UVs and atlas pages before GPU upload. Worker initialization waits for the matching scenery; generation tokens reject stale scenery loads as well as old worker snapshots. Successful geometry and compressed image Blobs are cached. The renderer decodes fresh ImageBitmaps on each scene entry and closes every bitmap after upload, failure or cancellation; GPU buffers and textures remain renderer-owned. Atlas allocation including mipmaps is capped at 128MiB, and the current five pages use about 106.7MiB. Photo/Solid switches a uniform; the loaded textures remain resident. Canvas size or quality changes resize the depth target; the maximum texture dimension and device pixel ratio cap bound allocation. Destruction releases owned buffers/textures/device resources and event listeners. Initialization checks WebGPU availability, adapter/device failures, feature/limit compatibility, shader compilation, and validation errors.

## Verification

`npm test`, `npm run typecheck`, and `npm run build` are the automated gates. `npm run benchmark` measures the CPU core. Browser validation must additionally check actual WGSL compilation, visible human geometry, motion, pause/resume, scenario changes, 5,000-agent operation, camera controls, and resizing. A successful build alone does not establish GPU correctness.

## PLATEAU data boundary

The conversion pipeline reads four pinned CityGML meshes. JGD2011 latitude/longitude is projected to plane rectangular zone IX and centered at 35.6595N, 139.7005E; the app uses x east, y up, z south. Each building is grounded using its lowest source geometry height, preserving its relative roof/wall shape. The data is an explicitly flattened ground study without multilevel navigation. Building photographs come from the same CityGML Appearance references; source ring IDs bind each photograph's UV coordinates to the geometry.

The renderer receives 40-byte geometry vertices and uint32 indices, plus a separate 12-byte-per-vertex appearance stream (UV and atlas page). Photo images are packed offline into equally sized atlases and uploaded as a mipmapped texture array. A page of -1 preserves solid materials for ground, signals and faces without photos. The Photo/Solid control changes rendering without resetting the simulation. The Worker imports the smaller polygon map, never the building rendering buffers or photographs. Buildings and map surfaces are triangulated offline with concave rings and holes; ground, road, sidewalks and zebra markings tile the plane without coplanar overlap. Provenance, source hashes, selected building IDs/LOD, manual corrections and limitations are recorded in `public/data/shibuya/manifest.json`. Reproduction steps are in [plateau-data.md](plateau-data.md).

PolygonRegion packs boundary segment IDs into contiguous lists for 1 m horizontal rows and 4 m square cells. The cell index covers each region's bounding rectangle. Cells without boundary segments store their inside/outside result, and a pedestrian whose body extends into a neighboring cell still checks the nearby edges for clearance. Swept segment checks and tangential sliding use the same clearance as classification. Before storing positions, UrbanGeometry validates Float32 rounding and, only when needed, reserves 0.1mm inward without increasing the requested travel distance. This keeps curb-side waiters from becoming crossers due to rounding. Flow fields retain only the connected component shared by all destinations; spawn cells come from valid sidewalk cells in that component. Shibuya chooses each trip’s purpose and destination at departure.
