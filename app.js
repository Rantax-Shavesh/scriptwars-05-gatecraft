'use strict';

/* ============================================================
   GateCraft (Lite) — fixed-grid digital logic simulator
   Pure vanilla JS. DOM gates, SVG wires, double-buffered ticks.
   No gate ever calls another gate: zero recursion by design.
   ============================================================ */

/* ---------- Constants ---------- */

const GRID_COLS = 12;
const GRID_ROWS = 8;
const CELL = 76;
const BOARD_W = GRID_COLS * CELL; // 912
const BOARD_H = GRID_ROWS * CELL; // 608
const NODE_W = 68;
const NODE_H = 52;
const STORAGE_KEY = 'gatecraft.workspace.v1';
const EXPORT_FILENAME = 'gatecraft-circuit.json';
const MIN_HZ = 1;
const MAX_HZ = 20;
const DEFAULT_HZ = 4;
const SAVE_DEBOUNCE_MS = 250;
const SVG_NS = 'http://www.w3.org/2000/svg';

/* ---------- Component catalogue ---------- */

const NODE_TYPES = {
  AND: { inputs: ['a', 'b'], output: true },
  OR: { inputs: ['a', 'b'], output: true },
  XOR: { inputs: ['a', 'b'], output: true },
  NOR: { inputs: ['a', 'b'], output: true },
  NOT: { inputs: ['a'], output: true },
  TOGGLE: { inputs: [], output: true },
  CLOCK: { inputs: [], output: true },
  LED: { inputs: ['a'], output: false },
};

const PALETTE_ORDER = ['AND', 'OR', 'NOT', 'XOR', 'NOR', 'TOGGLE', 'LED', 'CLOCK'];
const TYPE_LABELS = { TOGGLE: 'Toggle', LED: 'LED', CLOCK: 'Clock' };
const PRESET_LABELS = { 'sr-latch': 'SR-Latch', 'half-adder': 'Half Adder', 'ring-osc': 'Ring Oscillator' };

/* ---------- State ---------- */

const nodes = new Map(); // id → { id, type, gx, gy, state }
const wires = new Map(); // id → { id, from, to, toPin }
const wireByInput = new Map(); // `${nodeId}:${pin}` → wire
const nodeEls = new Map(); // id → element
const wireEls = new Map(); // id → { g, hit, visible }

let nextId = 1;
let tickCount = 0;
let isRunning = false;
let speedHz = DEFAULT_HZ;
let pendingWire = null; // { fromId }
let selectedId = null;
let drag = null;
let placingType = null;
let ghostEl = null;
let saveTimer = null;
let accumulator = 0;
let lastTimestamp = 0;

/* ---------- DOM references ---------- */

const board = document.getElementById('board');
const wireLayer = document.getElementById('wire-layer');
const paletteGrid = document.getElementById('palette-grid');
const playBtn = document.getElementById('play-btn');
const stepBtn = document.getElementById('step-btn');
const speedInput = document.getElementById('speed');
const speedLabel = document.getElementById('speed-label');
const tickEl = document.getElementById('tick-count');
const statsEl = document.getElementById('stats');
const statusEl = document.getElementById('status');
const exportBtn = document.getElementById('export-btn');
const importBtn = document.getElementById('import-btn');
const importInput = document.getElementById('import-input');
const clearBtn = document.getElementById('clear-btn');

/* ---------- Small utilities ---------- */

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function newId() {
  return nextId++;
}

function pinKeys(type) {
  return NODE_TYPES[type] ? [...NODE_TYPES[type].inputs] : [];
}

function hasOutput(type) {
  return Boolean(NODE_TYPES[type] && NODE_TYPES[type].output);
}

function labelFor(type) {
  return TYPE_LABELS[type] ?? type;
}

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle('is-error', Boolean(isError));
}

/* ---------- Gate evaluation (pure) ---------- */

function evaluateGate(type, a, b, prev) {
  switch (type) {
    case 'AND': return a & b;
    case 'OR': return a | b;
    case 'XOR': return a ^ b;
    case 'NOR': return (a | b) ? 0 : 1;
    case 'NOT': return a ? 0 : 1;
    case 'TOGGLE': return prev;
    case 'CLOCK': return prev ? 0 : 1;
    case 'LED': return a;
    default: return 0;
  }
}

/* ============================================================
   Tick engine — double buffered, zero recursion
   ============================================================ */

function readInput(nodeId, pin) {
  const w = wireByInput.get(nodeId + ':' + pin);
  if (!w) return 0;
  const src = nodes.get(w.from);
  return src ? src.state : 0;
}

function stepSimulation() {
  const nextStates = new Map(); // buffer B: next tick's outputs
  for (const node of nodes.values()) {
    // read phase: every gate sees committed tick-N state only
    const a = readInput(node.id, 'a');
    const b = readInput(node.id, 'b');
    nextStates.set(node.id, evaluateGate(node.type, a, b, node.state));
  }
  for (const [id, value] of nextStates) {
    // commit phase: atomic swap
    const node = nodes.get(id);
    if (node) node.state = value;
  }
  tickCount += 1;
  renderState();
}

function loop(timestamp) {
  if (!lastTimestamp) lastTimestamp = timestamp;
  let dt = timestamp - lastTimestamp;
  lastTimestamp = timestamp;
  if (dt < 0) dt = 0;
  if (dt > 250) dt = 250;
  if (isRunning) {
    accumulator += dt;
    const interval = 1000 / speedHz;
    let guard = 0;
    while (accumulator >= interval && guard < 8) {
      stepSimulation();
      accumulator -= interval;
      guard += 1;
    }
    if (guard === 8) accumulator = 0; // drop backlog, never spiral
  } else {
    accumulator = 0;
  }
  requestAnimationFrame(loop);
}

function setRunning(running) {
  isRunning = running;
  playBtn.textContent = running ? 'Pause' : 'Play';
  playBtn.setAttribute('aria-pressed', String(running));
  playBtn.classList.toggle('is-running', running);
  accumulator = 0;
  if (!running) scheduleSave();
  setStatus(running ? 'Running…' : 'Paused.');
}

function onStep() {
  if (isRunning) setRunning(false);
  stepSimulation();
  setStatus(`Stepped to tick ${tickCount}.`);
}

function toggleNode(id) {
  const node = nodes.get(id);
  if (!node) return;
  node.state = node.state ? 0 : 1;
  renderState();
  scheduleSave();
  setStatus(`${labelFor(node.type)} ${node.id} → ${node.state ? 'HIGH' : 'LOW'}.`);
}

/* ============================================================
   Rendering
   ============================================================ */

function renderState() {
  for (const node of nodes.values()) {
    const el = nodeEls.get(node.id);
    if (!el) continue;
    const val = node.state ? 1 : 0;
    const previous = Number(el.dataset.val);
    if (previous !== val) {
      el.dataset.val = String(val);
      el.classList.toggle('is-high', val === 1);
      el.classList.toggle('is-low', val === 0);
      el.classList.toggle('lit', node.type === 'LED' && val === 1);
      const badge = el.querySelector('.state-badge');
      if (badge) badge.textContent = String(val);
      const outPin = el.querySelector('.pin-out');
      if (outPin) outPin.classList.toggle('is-high', val === 1);
    }
    for (const inPin of el.querySelectorAll('.pin-in')) {
      const w = wireByInput.get(node.id + ':' + inPin.dataset.pin);
      const src = w ? nodes.get(w.from) : null;
      const high = Boolean(src && src.state);
      if (inPin.classList.contains('is-high') !== high) inPin.classList.toggle('is-high', high);
    }
  }

  for (const w of wires.values()) {
    const els = wireEls.get(w.id);
    if (!els) continue;
    const src = nodes.get(w.from);
    const val = src ? src.state : 0;
    const previous = Number(els.g.dataset.val);
    if (previous !== val) {
      els.g.dataset.val = String(val);
      els.visible.classList.toggle('is-high', val === 1);
      els.visible.classList.toggle('is-low', val === 0);
    }
  }

  tickEl.textContent = String(tickCount).padStart(4, '0');
  updateToolbar();
}

function updateToolbar() {
  statsEl.textContent = `${nodes.size} gate${nodes.size === 1 ? '' : 's'} · ${wires.size} wire${wires.size === 1 ? '' : 's'}`;
  speedLabel.textContent = `${speedHz} ticks/s`;
  tickEl.textContent = String(tickCount).padStart(4, '0');
}

function pinCenter(pinEl, boardRect) {
  const r = pinEl.getBoundingClientRect();
  return {
    x: r.left - boardRect.left + r.width / 2,
    y: r.top - boardRect.top + r.height / 2,
  };
}

function wirePath(x1, y1, x2, y2) {
  const midX = x1 + Math.max(18, (x2 - x1) / 2);
  return `M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`;
}

function renderWires() {
  if (!wires.size) return;
  const boardRect = board.getBoundingClientRect();
  for (const w of wires.values()) {
    const els = wireEls.get(w.id);
    const fromEl = nodeEls.get(w.from);
    const toEl = nodeEls.get(w.to);
    if (!els || !fromEl || !toEl) continue;
    const outPin = fromEl.querySelector('.pin-out');
    const inPin = toEl.querySelector(`.pin-in[data-pin="${w.toPin}"]`);
    if (!outPin || !inPin) continue;
    const start = pinCenter(outPin, boardRect);
    const end = pinCenter(inPin, boardRect);
    const d = wirePath(start.x, start.y, end.x, end.y);
    els.visible.setAttribute('d', d);
    els.hit.setAttribute('d', d);
  }
}

function createWireElement(w) {
  const g = document.createElementNS(SVG_NS, 'g');
  g.setAttribute('data-wire-id', String(w.id));
  const hit = document.createElementNS(SVG_NS, 'path');
  hit.setAttribute('class', 'wire-hit');
  const visible = document.createElementNS(SVG_NS, 'path');
  visible.setAttribute('class', 'wire is-low');
  hit.addEventListener('click', (event) => {
    event.stopPropagation();
    deleteWire(w.id);
  });
  g.append(hit, visible);
  wireLayer.appendChild(g);
  wireEls.set(w.id, { g, hit, visible });
}

/* ============================================================
   Gate glyphs (inline SVG, viewBox 0 0 64 40)
   ============================================================ */

function gateGlyph(type) {
  const open = '<svg viewBox="0 0 64 40" aria-hidden="true" focusable="false">';
  const close = '</svg>';
  const body = 'fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"';
  switch (type) {
    case 'AND':
      return `${open}<path d="M8 6 H30 A14 14 0 0 1 30 34 H8 Z" ${body}/>${close}`;
    case 'OR':
      return `${open}<path d="M8 6 Q34 6 48 20 Q34 34 8 34 Q18 20 8 6 Z" ${body}/>${close}`;
    case 'XOR':
      return `${open}<path d="M10 6 Q36 6 50 20 Q36 34 10 34 Q20 20 10 6 Z" ${body}/><path d="M3 6 Q13 20 3 34" ${body}/>${close}`;
    case 'NOR':
      return `${open}<path d="M8 6 Q34 6 48 20 Q34 34 8 34 Q18 20 8 6 Z" ${body}/><circle cx="52" cy="20" r="3.2" fill="none" stroke="currentColor" stroke-width="2.2"/>${close}`;
    case 'NOT':
      return `${open}<path d="M14 6 L46 20 L14 34 Z" ${body}/><circle cx="50" cy="20" r="3.2" fill="none" stroke="currentColor" stroke-width="2.2"/>${close}`;
    case 'TOGGLE':
      return `${open}<rect class="switch-track" x="8" y="12" width="48" height="16" rx="8" stroke-width="2"/><circle class="switch-knob" cx="18" cy="20" r="6"/>${close}`;
    case 'LED':
      return `${open}<circle class="led-glass" cx="32" cy="20" r="9" stroke-width="2"/><path class="led-ray" d="M32 8 V3 M32 32 V37 M20 20 H15 M44 20 H49 M24 12 L20 8 M40 12 L44 8 M24 28 L20 32 M40 28 L44 32" fill="none" stroke-width="2" stroke-linecap="round"/>${close}`;
    case 'CLOCK':
      return `${open}<path d="M6 26 H16 V12 H28 V26 H40 V12 H52 V26 H58" ${body}/>${close}`;
    default:
      return `${open}<rect x="12" y="10" width="40" height="20" rx="4" ${body}/>${close}`;
  }
}

/* ============================================================
   Nodes: create, place, drag, delete, select
   ============================================================ */

function isCellOccupied(gx, gy, exceptId = null) {
  for (const node of nodes.values()) {
    if (node.gx === gx && node.gy === gy && node.id !== exceptId) return true;
  }
  return false;
}

function cellFromPoint(clientX, clientY) {
  const r = board.getBoundingClientRect();
  const x = clientX - r.left;
  const y = clientY - r.top;
  if (x < 0 || y < 0 || x >= BOARD_W || y >= BOARD_H) return null;
  return {
    gx: clamp(Math.floor(x / CELL), 0, GRID_COLS - 1),
    gy: clamp(Math.floor(y / CELL), 0, GRID_ROWS - 1),
  };
}

function snapNodeElement(node) {
  const el = nodeEls.get(node.id);
  if (!el) return;
  el.style.left = `${node.gx * CELL + 4}px`;
  el.style.top = `${node.gy * CELL + 8}px`;
}

function buildNodeElement(node) {
  const el = document.createElement('div');
  el.className = 'gate-node is-low';
  el.dataset.id = String(node.id);
  el.dataset.type = node.type;
  el.dataset.pins = String(pinKeys(node.type).length);
  el.tabIndex = 0;
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', `${labelFor(node.type)} ${node.id}`);
  el.style.left = `${node.gx * CELL + 4}px`;
  el.style.top = `${node.gy * CELL + 8}px`;

  const inputs = pinKeys(node.type);
  el.innerHTML = `
    <button type="button" class="node-delete" aria-label="Delete ${labelFor(node.type)}">×</button>
    <span class="state-badge" aria-hidden="true">0</span>
    <span class="gate-glyph" aria-hidden="true">${gateGlyph(node.type)}</span>
    <span class="gate-name">${node.type}</span>
    ${inputs.map((p) => `<button type="button" class="pin pin-in" data-pin="${p}" aria-label="Input ${p}"></button>`).join('')}
    ${hasOutput(node.type) ? '<button type="button" class="pin pin-out" data-pin="y" aria-label="Output y"></button>' : ''}
  `;

  el.querySelector('.node-delete').addEventListener('click', (event) => {
    event.stopPropagation();
    deleteNode(node.id);
  });

  el.querySelectorAll('.pin-in').forEach((pin) => {
    pin.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!pendingWire) {
        setStatus('Click an output pin first.', true);
        return;
      }
      addWire(pendingWire.fromId, node.id, pin.dataset.pin);
      cancelPendingWire();
    });
  });

  const outPin = el.querySelector('.pin-out');
  if (outPin) {
    outPin.addEventListener('click', (event) => {
      event.stopPropagation();
      startPendingWire(node.id);
    });
  }

  attachNodePointer(el, node);
  return el;
}

function attachNodePointer(el, node) {
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (event.target.closest('.pin') || event.target.closest('.node-delete')) return;
    cancelPendingWire();
    const r = el.getBoundingClientRect();
    drag = {
      id: node.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origGx: node.gx,
      origGy: node.gy,
      grabX: event.clientX - r.left,
      grabY: event.clientY - r.top,
      moved: false,
    };
    el.setPointerCapture(event.pointerId);
    el.classList.add('is-dragging');
    event.preventDefault();
  });

  el.addEventListener('pointermove', (event) => {
    if (!drag || drag.id !== node.id || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && dx * dx + dy * dy < 16) return; // < 4 px: still a click
    drag.moved = true;
    const boardRect = board.getBoundingClientRect();
    const left = clamp(event.clientX - boardRect.left - drag.grabX, 0, BOARD_W - NODE_W);
    const top = clamp(event.clientY - boardRect.top - drag.grabY, 0, BOARD_H - NODE_H);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    renderWires();
  });

  const finish = (event, cancelled) => {
    if (!drag || drag.id !== node.id) return;
    const moved = drag.moved;
    const origGx = drag.origGx;
    const origGy = drag.origGy;
    drag = null;
    el.classList.remove('is-dragging');
    if (el.hasPointerCapture && el.hasPointerCapture(event.pointerId)) {
      el.releasePointerCapture(event.pointerId);
    }
    if (!moved) {
      snapNodeElement(node);
      if (!cancelled) {
        if (node.type === 'TOGGLE') toggleNode(node.id);
        else selectNode(node.id);
      }
      return;
    }
    if (cancelled) {
      node.gx = origGx;
      node.gy = origGy;
      snapNodeElement(node);
      renderWires();
      return;
    }
    const boardRect = board.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const centerX = r.left - boardRect.left + r.width / 2;
    const centerY = r.top - boardRect.top + r.height / 2;
    const gx = clamp(Math.floor(centerX / CELL), 0, GRID_COLS - 1);
    const gy = clamp(Math.floor(centerY / CELL), 0, GRID_ROWS - 1);
    if (isCellOccupied(gx, gy, node.id)) {
      node.gx = origGx;
      node.gy = origGy;
      setStatus('Cell occupied.', true);
    } else {
      node.gx = gx;
      node.gy = gy;
    }
    snapNodeElement(node);
    renderWires();
    renderState();
    scheduleSave();
  };

  el.addEventListener('pointerup', (event) => finish(event, false));
  el.addEventListener('pointercancel', (event) => finish(event, true));
  el.addEventListener('lostpointercapture', (event) => {
    if (drag && drag.id === node.id) finish(event, true);
  });
}

function addNode(type, gx, gy) {
  if (!NODE_TYPES[type]) return null;
  if (!Number.isInteger(gx) || !Number.isInteger(gy) || gx < 0 || gx >= GRID_COLS || gy < 0 || gy >= GRID_ROWS) {
    setStatus('Outside the board.', true);
    return null;
  }
  if (isCellOccupied(gx, gy)) {
    setStatus('Cell occupied.', true);
    return null;
  }
  const node = { id: newId(), type, gx, gy, state: 0 };
  nodes.set(node.id, node);
  const el = buildNodeElement(node);
  nodeEls.set(node.id, el);
  board.appendChild(el);
  rebuildIndexes();
  renderState();
  renderWires();
  selectNode(node.id);
  scheduleSave();
  setStatus(`Placed ${labelFor(type)}.`);
  return node;
}

function deleteNode(id) {
  const node = nodes.get(id);
  if (!node) return;
  const attached = [...wires.values()].filter((w) => w.from === id || w.to === id);
  for (const w of attached) deleteWire(w.id);
  nodes.delete(id);
  nodeEls.get(id)?.remove();
  nodeEls.delete(id);
  if (pendingWire && pendingWire.fromId === id) cancelPendingWire();
  if (selectedId === id) selectedId = null;
  if (drag && drag.id === id) drag = null;
  rebuildIndexes();
  renderWires();
  renderState();
  updateToolbar();
  scheduleSave();
  setStatus(`Deleted ${node.type} and ${attached.length} wire${attached.length === 1 ? '' : 's'}.`);
}

function selectNode(id) {
  if (selectedId != null) nodeEls.get(selectedId)?.classList.remove('is-selected');
  selectedId = id;
  if (id != null) nodeEls.get(id)?.classList.add('is-selected');
}

/* ============================================================
   Wiring
   ============================================================ */

function rebuildIndexes() {
  wireByInput.clear();
  for (const w of wires.values()) wireByInput.set(w.to + ':' + w.toPin, w);
}

function addWire(fromId, toId, toPin) {
  const from = nodes.get(fromId);
  const to = nodes.get(toId);
  if (!from || !to) {
    cancelPendingWire();
    return false;
  }
  if (fromId === toId) {
    setStatus("Can't wire a gate to itself.", true);
    cancelPendingWire();
    return false;
  }
  if (!hasOutput(from.type)) {
    setStatus('That component has no output pin.', true);
    cancelPendingWire();
    return false;
  }
  if (!pinKeys(to.type).includes(toPin)) {
    setStatus('That input pin does not exist.', true);
    cancelPendingWire();
    return false;
  }
  const existing = wireByInput.get(toId + ':' + toPin);
  if (existing) deleteWire(existing.id); // one driver per input
  const w = { id: newId(), from: fromId, to: toId, toPin };
  wires.set(w.id, w);
  createWireElement(w);
  rebuildIndexes();
  renderWires();
  renderState();
  scheduleSave();
  setStatus(`Wired ${labelFor(from.type)} → ${labelFor(to.type)}.${toPin}.`);
  return true;
}

function deleteWire(id) {
  const w = wires.get(id);
  if (!w) return;
  wires.delete(id);
  const els = wireEls.get(id);
  if (els) {
    els.g.remove();
    wireEls.delete(id);
  }
  rebuildIndexes();
  renderState();
  scheduleSave();
}

function startPendingWire(nodeId) {
  const node = nodes.get(nodeId);
  if (!node || !hasOutput(node.type)) return;
  if (pendingWire && pendingWire.fromId === nodeId) {
    cancelPendingWire();
    return;
  }
  cancelPendingWire();
  pendingWire = { fromId: nodeId };
  nodeEls.get(nodeId)?.querySelector('.pin-out')?.classList.add('is-pending');
  setStatus('Click an input pin to finish the wire · Esc to cancel.');
}

function cancelPendingWire() {
  if (pendingWire) {
    nodeEls.get(pendingWire.fromId)?.querySelector('.pin-out')?.classList.remove('is-pending');
    pendingWire = null;
  }
  ghostEl?.remove();
  ghostEl = null;
}

function updateGhost(event) {
  if (!pendingWire) return;
  const fromEl = nodeEls.get(pendingWire.fromId);
  const outPin = fromEl?.querySelector('.pin-out');
  if (!outPin) return;
  const boardRect = board.getBoundingClientRect();
  const start = pinCenter(outPin, boardRect);
  const x2 = event.clientX - boardRect.left;
  const y2 = event.clientY - boardRect.top;
  if (!ghostEl) {
    ghostEl = document.createElementNS(SVG_NS, 'path');
    ghostEl.setAttribute('class', 'wire-ghost');
    wireLayer.appendChild(ghostEl);
  }
  ghostEl.setAttribute('d', `M ${start.x} ${start.y} L ${x2} ${y2}`);
}

/* ============================================================
   Placement UI
   ============================================================ */

function setPlacing(type) {
  placingType = type;
  document.querySelectorAll('.palette-btn').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.type === type));
  });
  board.classList.toggle('is-placing', Boolean(type));
  if (type) setStatus(`Click an empty cell to place ${labelFor(type)} · Esc to stop.`);
}

function buildPalette() {
  for (const type of PALETTE_ORDER) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'palette-btn';
    btn.dataset.type = type;
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = `<span class="palette-glyph" aria-hidden="true">${gateGlyph(type)}</span><span>${labelFor(type)}</span>`;
    btn.addEventListener('click', () => {
      cancelPendingWire();
      setPlacing(placingType === type ? null : type);
    });
    paletteGrid.appendChild(btn);
  }
}

/* ============================================================
   Serialization, validation, import / export, autosave
   ============================================================ */

function serializeCircuit() {
  return {
    app: 'gatecraft-lite',
    version: 1,
    nextId,
    nodes: [...nodes.values()].map(({ id, type, gx, gy, state }) => ({ id, type, gx, gy, state })),
    wires: [...wires.values()].map(({ id, from, to, toPin }) => ({ id, from, to, toPin })),
  };
}

function validateCircuit(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'Invalid circuit file: expected a JSON object.' };
  }
  if (!Array.isArray(data.nodes) || !Array.isArray(data.wires)) {
    return { ok: false, error: 'Invalid circuit file: "nodes" and "wires" must be arrays.' };
  }
  const nodeIds = new Set();
  const occupied = new Set();
  const cleanNodes = [];
  for (const raw of data.nodes) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, error: 'Invalid circuit file: every node must be an object.' };
    }
    const id = Number(raw.id);
    if (!Number.isInteger(id) || id < 1) {
      return { ok: false, error: `Invalid circuit file: node id ${JSON.stringify(raw.id)} must be an integer ≥ 1.` };
    }
    if (nodeIds.has(id)) {
      return { ok: false, error: `Invalid circuit file: duplicate node id ${id}.` };
    }
    if (!Object.prototype.hasOwnProperty.call(NODE_TYPES, raw.type)) {
      return { ok: false, error: `Invalid circuit file: node ${id} has unknown type ${raw.type}.` };
    }
    const gx = Number(raw.gx);
    const gy = Number(raw.gy);
    if (!Number.isInteger(gx) || gx < 0 || gx >= GRID_COLS || !Number.isInteger(gy) || gy < 0 || gy >= GRID_ROWS) {
      return { ok: false, error: `Invalid circuit file: node ${id} is outside the ${GRID_COLS}×${GRID_ROWS} grid.` };
    }
    const cellKey = `${gx}:${gy}`;
    if (occupied.has(cellKey)) {
      return { ok: false, error: `Invalid circuit file: node ${id} shares cell ${gx},${gy} with another node.` };
    }
    occupied.add(cellKey);
    nodeIds.add(id);
    cleanNodes.push({ id, type: raw.type, gx, gy, state: raw.state ? 1 : 0 });
  }

  const nodeById = new Map(cleanNodes.map((n) => [n.id, n]));
  const wireIds = new Set();
  const drivenInputs = new Set();
  const cleanWires = [];
  let skippedWires = 0;
  for (const raw of data.wires) {
    if (!raw || typeof raw !== 'object') { skippedWires += 1; continue; }
    const id = Number(raw.id);
    const from = Number(raw.from);
    const to = Number(raw.to);
    const toPin = raw.toPin;
    const fromNode = nodeById.get(from);
    const toNode = nodeById.get(to);
    const valid = Number.isInteger(id) && id >= 1
      && !wireIds.has(id)
      && fromNode && toNode
      && hasOutput(fromNode.type)
      && from !== to
      && pinKeys(toNode.type).includes(toPin)
      && !drivenInputs.has(`${to}:${toPin}`);
    if (!valid) { skippedWires += 1; continue; }
    wireIds.add(id);
    drivenInputs.add(`${to}:${toPin}`);
    cleanWires.push({ id, from, to, toPin });
  }
  return { ok: true, nodes: cleanNodes, wires: cleanWires, skippedWires };
}

function clearWorkspace({ silent = false } = {}) {
  cancelPendingWire();
  selectNode(null);
  drag = null;
  for (const el of nodeEls.values()) el.remove();
  nodeEls.clear();
  for (const { g } of wireEls.values()) g.remove();
  wireEls.clear();
  nodes.clear();
  wires.clear();
  wireByInput.clear();
  if (!silent) {
    renderState();
    updateToolbar();
  }
}

function loadCircuit(data, { silent = false } = {}) {
  clearWorkspace({ silent: true });
  const sourceNodes = Array.isArray(data.nodes) ? data.nodes : [];
  const sourceWires = Array.isArray(data.wires) ? data.wires : [];
  for (const n of sourceNodes) {
    const node = { id: n.id, type: n.type, gx: n.gx, gy: n.gy, state: n.state ? 1 : 0 };
    nodes.set(node.id, node);
    const el = buildNodeElement(node);
    nodeEls.set(node.id, el);
    board.appendChild(el);
  }
  for (const w of sourceWires) {
    const wire = { id: w.id, from: w.from, to: w.to, toPin: w.toPin };
    wires.set(wire.id, wire);
    createWireElement(wire);
  }
  const allIds = [...nodes.keys(), ...wires.keys()];
  // Collision-proof: even a missing/stale nextId lands above every imported id.
  nextId = Math.max(Number(data.nextId) || 1, ...allIds) + 1;
  rebuildIndexes();
  renderWires();
  renderState();
  updateToolbar();
  if (!silent) scheduleSave();
}

function exportJSON() {
  const blob = new Blob([JSON.stringify(serializeCircuit(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = EXPORT_FILENAME;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  setStatus(`Exported ${nodes.size} gates · ${wires.size} wires.`);
}

function importJSON(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    setStatus('Import failed: that file is not valid JSON.', true);
    return false;
  }
  const result = validateCircuit(data);
  if (!result.ok) {
    setStatus(result.error, true);
    return false;
  }
  loadCircuit(
    { app: 'gatecraft-lite', version: 1, nextId: data.nextId, nodes: result.nodes, wires: result.wires },
    { silent: false },
  );
  const skipped = result.skippedWires
    ? ` · skipped ${result.skippedWires} invalid wire${result.skippedWires === 1 ? '' : 's'}`
    : '';
  setStatus(`Imported ${result.nodes.length} gates · ${result.wires.length} wires${skipped}.`);
  return true;
}

function saveNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(serializeCircuit()));
  } catch (err) {
    /* storage may be unavailable or full: never break the app */
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, SAVE_DEBOUNCE_MS);
}

function restoreWorkspace() {
  let raw = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch (err) {
    raw = null;
  }
  if (raw) {
    try {
      const data = JSON.parse(raw);
      const result = validateCircuit(data);
      if (result.ok) {
        loadCircuit(
          { app: 'gatecraft-lite', version: 1, nextId: data.nextId, nodes: result.nodes, wires: result.wires },
          { silent: true },
        );
        setStatus('Workspace restored from localStorage.');
        return;
      }
    } catch (err) {
      /* corrupt storage: fall through to the default preset */
    }
  }
  loadPreset('sr-latch', { silent: true });
  setStatus('SR-Latch preset loaded. Press Play to tick.');
}

/* ============================================================
   Presets
   ============================================================ */

const PRESETS = {
  'sr-latch': {
    app: 'gatecraft-lite',
    version: 1,
    nextId: 12,
    nodes: [
      { id: 1, type: 'TOGGLE', gx: 0, gy: 1, state: 0 },
      { id: 2, type: 'TOGGLE', gx: 0, gy: 5, state: 0 },
      { id: 3, type: 'NOR', gx: 3, gy: 5, state: 1 },
      { id: 4, type: 'NOR', gx: 3, gy: 1, state: 0 },
      { id: 5, type: 'LED', gx: 8, gy: 5, state: 0 },
      { id: 6, type: 'LED', gx: 8, gy: 1, state: 0 },
    ],
    wires: [
      { id: 7, from: 2, to: 3, toPin: 'a' }, // R → NOR_Q.a
      { id: 8, from: 4, to: 3, toPin: 'b' }, // Q̄ → NOR_Q.b
      { id: 9, from: 1, to: 4, toPin: 'a' }, // S → NOR_Qbar.a
      { id: 10, from: 3, to: 4, toPin: 'b' }, // Q → NOR_Qbar.b
      { id: 11, from: 3, to: 5, toPin: 'a' }, // Q → LED_Q.a
      { id: 12, from: 4, to: 6, toPin: 'a' }, // Q̄ → LED_Qbar.a
    ],
  },
  'half-adder': {
    app: 'gatecraft-lite',
    version: 1,
    nextId: 12,
    nodes: [
      { id: 1, type: 'TOGGLE', gx: 0, gy: 1, state: 0 },
      { id: 2, type: 'TOGGLE', gx: 0, gy: 5, state: 0 },
      { id: 3, type: 'XOR', gx: 3, gy: 1, state: 0 },
      { id: 4, type: 'AND', gx: 3, gy: 5, state: 0 },
      { id: 5, type: 'LED', gx: 7, gy: 1, state: 0 },
      { id: 6, type: 'LED', gx: 7, gy: 5, state: 0 },
    ],
    wires: [
      { id: 7, from: 1, to: 3, toPin: 'a' }, // A → XOR.a
      { id: 8, from: 2, to: 3, toPin: 'b' }, // B → XOR.b
      { id: 9, from: 1, to: 4, toPin: 'a' }, // A → AND.a
      { id: 10, from: 2, to: 4, toPin: 'b' }, // B → AND.b
      { id: 11, from: 3, to: 5, toPin: 'a' }, // XOR → LED_SUM.a
      { id: 12, from: 4, to: 6, toPin: 'a' }, // AND → LED_CARRY.a
    ],
  },
  'ring-osc': {
    app: 'gatecraft-lite',
    version: 1,
    nextId: 8,
    nodes: [
      { id: 1, type: 'NOT', gx: 1, gy: 3, state: 1 },
      { id: 2, type: 'NOT', gx: 4, gy: 3, state: 0 },
      { id: 3, type: 'NOT', gx: 7, gy: 3, state: 0 },
      { id: 4, type: 'LED', gx: 10, gy: 3, state: 0 },
    ],
    wires: [
      { id: 5, from: 1, to: 2, toPin: 'a' }, // N1 → N2
      { id: 6, from: 2, to: 3, toPin: 'a' }, // N2 → N3
      { id: 7, from: 3, to: 1, toPin: 'a' }, // N3 → N1 (feedback)
      { id: 8, from: 3, to: 4, toPin: 'a' }, // N3 → LED
    ],
  },
};

function loadPreset(name, { silent = false } = {}) {
  const preset = PRESETS[name];
  if (!preset) return;
  setPlacing(null);
  cancelPendingWire();
  loadCircuit(JSON.parse(JSON.stringify(preset)), { silent });
  if (!silent) setStatus(`${PRESET_LABELS[name]} preset loaded.`);
}

/* ============================================================
   Event wiring
   ============================================================ */

function bindToolbar() {
  playBtn.addEventListener('click', () => setRunning(!isRunning));
  stepBtn.addEventListener('click', onStep);
  speedInput.addEventListener('input', () => {
    speedHz = clamp(Number(speedInput.value) || DEFAULT_HZ, MIN_HZ, MAX_HZ);
    updateToolbar();
  });
}

function bindBoard() {
  board.addEventListener('click', (event) => {
    if (event.target.closest('.gate-node') || event.target.closest('.wire-hit')) return;
    const cell = cellFromPoint(event.clientX, event.clientY);
    if (placingType) {
      if (!cell) return;
      addNode(placingType, cell.gx, cell.gy);
      return;
    }
    if (pendingWire) {
      cancelPendingWire();
      setStatus('Wire cancelled.');
      return;
    }
    selectNode(null);
  });

  board.addEventListener('pointermove', updateGhost);

  board.addEventListener('contextmenu', (event) => {
    if (!placingType && !pendingWire) return;
    event.preventDefault();
    cancelPendingWire();
    setPlacing(null);
  });
}

function bindKeyboard() {
  window.addEventListener('keydown', (event) => {
    const tag = event.target && event.target.tagName;
    const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (event.key === 'Escape') {
      cancelPendingWire();
      setPlacing(null);
      selectNode(null);
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && !inField) {
      if (selectedId != null) {
        event.preventDefault();
        deleteNode(selectedId);
      }
      return;
    }
    if (event.code === 'Space' && event.target === document.body) {
      event.preventDefault();
      setRunning(!isRunning);
    }
  });
}

function bindFileActions() {
  exportBtn.addEventListener('click', exportJSON);
  importBtn.addEventListener('click', () => importInput.click());
  importInput.addEventListener('change', async () => {
    const file = importInput.files && importInput.files[0];
    importInput.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      importJSON(text);
    } catch (err) {
      setStatus('Import failed: could not read the file.', true);
    }
  });
  clearBtn.addEventListener('click', () => {
    clearWorkspace();
    setStatus('Workspace cleared.');
    scheduleSave();
  });
  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => loadPreset(btn.dataset.preset));
  });
  window.addEventListener('pagehide', saveNow);
}

/* ============================================================
   Boot
   ============================================================ */

function init() {
  buildPalette();
  bindToolbar();
  bindBoard();
  bindKeyboard();
  bindFileActions();
  restoreWorkspace();
  updateToolbar();
  requestAnimationFrame(loop);

  window.GateCraft = {
    getState() {
      return {
        nodes: [...nodes.values()].map((n) => ({ ...n })),
        wires: [...wires.values()].map((w) => ({ ...w })),
        nextId,
        tickCount,
        isRunning,
        speedHz,
        pendingWire: pendingWire ? { ...pendingWire } : null,
      };
    },
    stepSimulation,
    loadPreset: (name) => loadPreset(name),
    toggleNode,
  };
}

init();
