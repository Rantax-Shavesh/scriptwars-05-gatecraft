# GateCraft (Lite) — Script Wars 2026 · Task 05

A fixed-grid digital logic workbench with a double-buffered tick engine, so cross-coupled latches and ring oscillators simulate forever without a stack overflow. **Live demo:** https://rantax-shavesh.github.io/scriptwars-05-gatecraft/ · Built with pure HTML, CSS and JavaScript — no libraries, no frameworks, no build step.

![GateCraft main view](screenshots/sr-latch.png)

## What it does

- Fixed 12 × 8 grid board (`GRID_COLS = 12`, `GRID_ROWS = 8`, `CELL = 76` → 912 × 608 px) with DOM gate chips and SVG wires.
- Place **AND, OR, NOT, XOR, NOR, TOGGLE, LED and CLOCK** from the palette, drag them between cells (grid-snapped on drop), and delete them with the `×` button or the `Delete` key.
- Click an output pin, then an input pin, to wire gates; the rubber-band ghost follows the pointer. Each input has exactly one driver (a second wire replaces the first), and clicking a wire deletes it.
- HIGH/LOW is shown live on output pins, input pins, wires and LEDs: lime `#B8F229` with a glow for HIGH, slate `#3C4A63` for LOW.
- Double-buffered tick engine with **Play / Pause / Step** and a 1–20 Hz speed slider. The SR-Latch (two cross-coupled NOR gates) holds its state, and the 3-inverter ring oscillates, with zero recursion.
- Three one-click presets: **SR-Latch**, **Half Adder**, **Ring Oscillator**.
- Export the circuit as JSON, import a validated JSON file with readable errors, auto-save to `localStorage`, and restore on reload.
- Deleting a gate removes every attached wire from state, index, SVG and DOM.
- `window.GateCraft` debug hook exposes `getState()`, `stepSimulation`, `loadPreset` and `toggleNode`.

## How it works

`app.js` keeps one state object per app family: `nodes` (a `Map` of `id → { id, type, gx, gy, state }`), `wires` (`id → { id, from, to, toPin }`), and `wireByInput` (a derived index `${nodeId}:${pin} → wire`) rebuilt by `rebuildIndexes()`. DOM elements live in `nodeEls`/`wireEls`, so every state entry has a matching element handle.

The engine is `readInput` → `evaluateGate` → `stepSimulation` → `renderState`:

```js
function stepSimulation() {
  const nextStates = new Map();                  // buffer B
  for (const node of nodes.values()) {           // read phase: tick N only
    const a = readInput(node.id, 'a');
    const b = readInput(node.id, 'b');
    nextStates.set(node.id, evaluateGate(node.type, a, b, node.state));
  }
  for (const [id, value] of nextStates) {        // commit phase: atomic swap
    nodes.get(id).state = value;
  }
  tickCount += 1;
  renderState();
}
```

`readInput(nodeId, pin)` only ever reads committed `node.state` values, so a gate never calls another gate and cycles are harmless. A `requestAnimationFrame` loop accumulates elapsed time and runs `stepSimulation()` at `1000 / speedHz`, with a guard of at most 8 steps per frame. `renderState()` caches the last value in `el.dataset.val` to skip untouched DOM writes; `renderWires()` recomputes orthogonal SVG paths from live pin rectangles.

### JSON schema

```json
{
  "app": "gatecraft-lite",
  "version": 1,
  "nextId": 23,
  "nodes": [{ "id": 1, "type": "TOGGLE", "gx": 0, "gy": 1, "state": 0 }],
  "wires": [{ "id": 18, "from": 1, "to": 4, "toPin": "a" }]
}
```

`serializeCircuit()` produces exactly this shape. `importJSON(text)` parses and validates it with `validateCircuit(data)` **before** touching the board: unknown node types, duplicate ids, out-of-grid or overlapping cells reject the whole file; wires with dangling references, bad pins or duplicate drivers are skipped and counted. `loadCircuit(data)` then rebuilds state and DOM, and recomputes `nextId`.

### Presets (real ids and counts)

| Preset | Gates / wires | Node ids | Wire ids |
|---|---|---|---|
| SR-Latch | 6 / 6 | `S=1`, `R=2`, `NOR_Q=3`, `NOR_Qbar=4`, `LED_Q=5`, `LED_Qbar=6` | 7–12 |
| Half Adder | 6 / 6 | `A=1`, `B=2`, `XOR1=3`, `AND1=4`, `LED_SUM=5`, `LED_CARRY=6` | 7–12 |
| Ring Oscillator | 4 / 4 | `N1=1`, `N2=2`, `N3=3`, `LED=4` | 5–8 |

The SR-Latch preset starts at `NOR_Q.state = 1`, `NOR_Qbar.state = 0`, which is a stable solution of `Q = NOR(R, Q̄)`, `Q̄ = NOR(S, Q)` with S = R = 0.

## Answers to the brief's questions

### Q1 - Open your stepSimulation function and walk me through two ticks of an SR-Latch using your actual variables. What would break in your code if you updated the wire values directly instead of using a second buffer?

In the SR-Latch preset the ids are `S=1`, `R=2`, `NOR_Q=3`, `NOR_Qbar=4`, `LED_Q=5`, `LED_Qbar=6`; the wires are 7 (`R→3.a`), 8 (`4→3.b`), 9 (`S→4.a`), 10 (`3→4.b`), 11 (`3→5.a`), 12 (`4→6.a`). Start from the preset state `Q=1, Q̄=0` and click R, so `R.state = 1`:

**Tick N.** `stepSimulation()` creates `nextStates = new Map()`.
- `NOR_Q` (3): `a = readInput(3,'a')` follows wire 7 to `nodes.get(2).state` = **1**; `b = readInput(3,'b')` follows wire 8 to `nodes.get(4).state` = **0**. `evaluateGate('NOR', 1, 0, 1)` = `(1|0) ? 0 : 1` = **0**.
- `NOR_Qbar` (4): `a = readInput(4,'a')` follows wire 9 to `S.state` = **0**; `b = readInput(4,'b')` follows wire 10 to `nodes.get(3).state` = **1** (the old Q). `evaluateGate('NOR', 0, 1, 0)` = **0**.
- The LEDs read the old committed values too: `LED_Q` next = 1, `LED_Qbar` next = 0.

Commit writes all four values at once: `Q=0, Q̄=0, LED_Q=1, LED_Qbar=0`. Both latch outputs are momentarily 0 (the "forbidden" state), which is expected: one tick later it resolves.

**Tick N+1.**
- `NOR_Q`: `a = 1` (R still held), `b = Q̄ = 0` → `NOR(1,0)` = **0**.
- `NOR_Qbar`: `a = 0` (S released), `b = Q = 0` → `NOR(0,0)` = **1**.
- `LED_Qbar` reads the previous `Q̄ = 0` → 0.

Commit: `Q=0, Q̄=1`. One more tick lights `LED_Qbar`. Releasing R leaves `Q = NOR(0,1) = 0`, `Q̄ = NOR(0,0) = 1` — the latch holds.

**Without the second buffer**, writing `node.state` in place inside the loop means a gate's result depends on `nodes` Map iteration order: `NOR_Qbar` would read the *already updated* Q from the same tick (a half-tick race), so the two cross-coupled gates compute from mixed tick data. The latch becomes order-dependent and can chatter or settle in the invalid both-1 state instead of holding. And the classic recursive `getOutput()` implementation on this cycle throws `RangeError: Maximum call stack size exceeded`. With buffer A (committed state) and buffer B (`nextStates`), every gate sees one consistent snapshot, so the result is deterministic.

### Q2 — When I delete a gate that has 3 wires attached, show me everything you clean up in your state and on the screen. Also, after I import a saved JSON file and place a new gate, how do you stop its ID from clashing with the imported ones?

**Delete cascade.** In the Half Adder preset, deleting `XOR1` (id 3) touches exactly three wires: 7 (`A→3.a`), 8 (`B→3.b`) and 11 (`3→LED_SUM.a`). `deleteNode(3)` runs:

1. `attached = [...wires.values()].filter(w => w.from === id || w.to === id)` → 3 wires.
2. `deleteWire(w.id)` for each: `wires.delete(id)`; remove the wire's `<g>` (the transparent hit path plus the visible path) from `#wire-layer`; `wireEls.delete(id)`; `rebuildIndexes()` (so `wireByInput` drops `3:a`, `3:b` and `5:a`); `renderState()`; `scheduleSave()`.
3. `nodes.delete(3)`; the gate element is removed from the board and `nodeEls.delete(3)`.
4. Transient references are cleared: `pendingWire` if it pointed at the gate (via `cancelPendingWire()`), `selectedId`, `drag`.
5. Finally `rebuildIndexes()`, `renderWires()`, `renderState()` (the `LED_SUM` input now reads `readInput(5,'a')` → no wire → 0), `updateToolbar()`, `scheduleSave()`, and the status line `Deleted XOR and 3 wires.`

Counts before → after: **6 nodes / 6 wires → 5 nodes / 3 wires**; SVG wire groups **6 → 3**; `wireByInput` entries **6 → 3** (only `4:a`, `4:b`, `6:a` remain). No dangling references survive.

**ID collision after import.** There is one shared counter for nodes *and* wires: `newId()` returns `nextId++`. `loadCircuit(data)` finishes with:

```js
nextId = Math.max(Number(data.nextId) || 1, ...allIds) + 1;
```

where `allIds` is every imported node and wire id. So a file with a missing or stale `nextId` (for example `nextId: 1` while ids 1–12 are in use) still leaves the counter at 13. Placing a new gate calls `newId()` → id 13, above every imported id, no clash. `nextId` is persisted in `localStorage` and in every exported JSON. The E2E suite proves it: import a 6-gate/6-wire file with `nextId: 1`, place an AND gate, and its id is 13.

## Acceptance checklist

- [x] Clean fixed-grid workspace (pure DOM gates + SVG wires).
- [x] Place AND, OR, NOT, XOR, Toggle, LED (plus NOR, Clock) from the palette; drag gates (grid-snap on drop); delete gates.
- [x] Connect output pin → input pin → visible wire; click a wire to delete it.
- [x] HIGH/LOW clearly shown on wires, pins and LEDs in real time.
- [x] Double-buffered tick engine + Play/Pause/Single-Step/speed slider.
- [x] SR-Latch (2 cross-coupled NOR) runs stably and toggles S/R; Ring Oscillator oscillates — zero stack overflow.
- [x] Deleting a gate removes every attached wire from state, index, SVG and DOM.
- [x] 3 presets one-click (SR-Latch, Half Adder, Ring Oscillator).
- [x] Export JSON download; Import JSON file (validated, readable errors); auto-save to localStorage; reload restores.
- [x] `OPT` Clock Pulse component · `OPT` NOR (enables the classic 2-gate SR-Latch).
- [x] Zero console errors across wiring, deletion, import/export; README documents the tick loop, JSON schema and both answers.
- [x] Responsive down to 390 × 844 (board scrolls inside its own wrapper), keyboard-operable pins, `aria-live` status, reduced motion respected.

## Screenshots

| | |
|---|---|
| ![SR-Latch running](screenshots/sr-latch.png) | ![Half adder with both inputs HIGH](screenshots/half-adder.png) |
| ![Wiring a pending connection](screenshots/wiring.png) | |

## Run locally

```powershell
cd scriptwars-05-gatecraft
python -m http.server 8000
```

Then open http://localhost:8000 (opening `index.html` directly also works). Deploying is just pushing the folder to a GitHub Pages branch — no build step, and `.nojekyll` keeps the static files served as-is.

## More Script Wars 2026 entries

- [CadenceLock (Lite)](https://rantax-shavesh.github.io/scriptwars-01-cadence-lock/) - keystroke rhythm authenticator
- [PixelReplay](https://rantax-shavesh.github.io/scriptwars-02-pixel-replay/) - 16×16 pixel studio with time-lapse replay
- [PortalTab (2-Window)](https://rantax-shavesh.github.io/scriptwars-03-portal-tab/) - cross-window physics handoff
- [LogStream 50K (Lite)](https://rantax-shavesh.github.io/scriptwars-04-logstream-50k/) - zero-jank virtualized log terminal
