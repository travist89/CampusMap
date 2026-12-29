import { MapViewController } from './mapView.js';
import { FloorEditorController } from './floorEditor.js';
import { renderInspector } from './inspector.js';
import { initImportModal, populateNinjaConfig } from './importModal.js';
import { localToLngLat } from './geo.js';

const LABEL_MODE_KEY = 'campusmap.labelMode';

function loadInitialLabelMode() {
  try {
    return localStorage.getItem(LABEL_MODE_KEY) === 'username' ? 'username' : 'hostname';
  } catch {
    return 'hostname';
  }
}

const state = {
  campus: null,
  ninjaDevices: [],
  adUsers: [],
  ninjaConfig: null,

  ninjaByHost: new Map(),
  adBySam: new Map(),
  adByUpn: new Map(),
  adByDisplay: new Map(),

  virtualAnnexes: [],
  virtualAnnexById: new Map(),
  virtualAnnexByParentId: new Map(),
  annexMatchedUnplacedHosts: new Set(),

  mode: 'map', // 'map' | 'editor'
  labelMode: loadInitialLabelMode(), // 'hostname' | 'username'
  focusedBuildingId: null,
  activeFloorId: null,
  selection: null, // { type: 'station'|'room'|'wall'|'building', buildingId, floorId?, id }
  aligningBuildingId: null,
  isSyncing: false
};

let mapCtrl;
let editorCtrl;
let importModalCtrl;
let liveEventSource = null;

// Bulletproof serialized save state machine
let saveTimer = null;
let saveInFlight = false;
let saveRevision = 0;
let lastSavedRevision = 0;
let lastSavedAt = null;
let saveErrorMsg = '';

document.addEventListener('DOMContentLoaded', () => {
  bootstrap();
});

async function bootstrap() {
  initControllers();
  bindGlobalUi();
  syncLabelToggleButtons();
  updateSaveBadges('saved');
  await loadSnapshot(true);
  connectLiveEvents();
  setInterval(() => renderLivePill(), 15000);
}

function getStationMapLabel(st, resolved) {
  if (state.labelMode === 'username') {
    return resolved?.shortPinLabel || resolved?.displayName || st.hostname || st.label || 'Desk';
  }
  return st.hostname || st.label || resolved?.displayName || 'Desk';
}

function syncLabelToggleButtons() {
  document.getElementById('btnLabelHost')?.classList.toggle('active', state.labelMode === 'hostname');
  document.getElementById('btnLabelUser')?.classList.toggle('active', state.labelMode === 'username');
}

function setLabelMode(mode) {
  const next = mode === 'username' ? 'username' : 'hostname';
  state.labelMode = next;
  try {
    localStorage.setItem(LABEL_MODE_KEY, next);
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
  syncLabelToggleButtons();
  renderAll();
}

function initControllers() {
  mapCtrl = new MapViewController('map', {
    resolveStation,
    getStationMapLabel,
    onSelectBuilding: (buildingId, fly) => focusBuilding(buildingId, null, fly),
    onSelectFloor: (floorId) => selectFloor(floorId),
    onClearFocus: () => clearBuildingFocus(),
    onSelectStation: (buildingId, floorId, stationId) => {
      focusBuilding(buildingId, floorId, false);
      setSelection({ type: 'station', buildingId, floorId, id: stationId });
    },
    onPlaceNewBuilding: (lng, lat) => createNewBuildingAt(lng, lat)
  });

  editorCtrl = new FloorEditorController(document.getElementById('editorCanvas'), {
    resolveStation,
    getLabelMode: () => state.labelMode,
    onDirty: () => markDirty(),
    onSelectionChange: (sel) => {
      if (!sel) {
        setSelection(null);
      } else {
        setSelection({
          type: sel.type,
          buildingId: state.focusedBuildingId,
          floorId: state.activeFloorId,
          id: sel.id
        });
      }
    },
    onMutate: (msg) => {
      scheduleSave();
      renderAll();
      if (msg) toast(msg);
    },
    onShortcutTool: (tool) => selectEditorTool(tool)
  });

  importModalCtrl = initImportModal({
    onOpen: () => populateNinjaConfig(state.ninjaConfig),
    onConfigSaved: (savedCfg) => {
      state.ninjaConfig = savedCfg;
      renderLivePill();
    },
    onDataChanged: async () => {
      await loadSnapshot(false);
      toast('Directory data refreshed');
    }
  });
}

function connectLiveEvents() {
  if (typeof EventSource === 'undefined' || liveEventSource) return;
  try {
    liveEventSource = new EventSource('/api/events');
    liveEventSource.addEventListener('ninja-syncing', () => {
      state.isSyncing = true;
      renderLivePill();
    });
    liveEventSource.addEventListener('ninja-updated', async () => {
      state.isSyncing = false;
      await refreshLiveDataOnly();
    });
    liveEventSource.addEventListener('ninja-config', (ev) => {
      try {
        state.ninjaConfig = JSON.parse(ev.data);
        populateNinjaConfig(state.ninjaConfig);
      } catch {
        // Ignore malformed event payload.
      }
      renderLivePill();
    });
    liveEventSource.addEventListener('ninja-error', (ev) => {
      state.isSyncing = false;
      try {
        const data = JSON.parse(ev.data);
        if (state.ninjaConfig) {
          state.ninjaConfig.lastSyncError = data.error || 'Sync failed';
          state.ninjaConfig.lastAttemptUtc = data.attemptedUtc || new Date().toISOString();
          populateNinjaConfig(state.ninjaConfig);
        }
      } catch {
        // Ignore malformed event payload.
      }
      renderLivePill();
    });
  } catch {
    liveEventSource = null;
  }
}

async function refreshLiveDataOnly() {
  try {
    const resp = await fetch('/api/snapshot');
    if (!resp.ok) return;
    const snap = await resp.json();
    state.ninjaDevices = snap.ninjaDevices || [];
    state.adUsers = snap.adUsers || [];
    state.ninjaConfig = snap.ninjaConfig;
    if (!saveInFlight && !saveTimer && lastSavedRevision === saveRevision && snap.campus) {
      state.campus = snap.campus;
    }
    rebuildIndexes();
    populateNinjaConfig(state.ninjaConfig);
    populateUnassignedLocationOptions();

    const active = document.activeElement;
    const inspectorBody = document.getElementById('inspectorBody');
    const editingInspector = !!(active && inspectorBody?.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName));
    renderAll({ skipInspector: editingInspector });
  } catch {
    // Keep existing UI state if refresh fails temporarily.
  }
}

async function loadSnapshot(firstLoad) {
  const resp = await fetch('/api/snapshot');
  const snap = await resp.json();
  state.campus = snap.campus;
  state.ninjaDevices = snap.ninjaDevices || [];
  state.adUsers = snap.adUsers || [];
  state.ninjaConfig = snap.ninjaConfig;
  rebuildIndexes();
  populateNinjaConfig(state.ninjaConfig);
  populateUnassignedLocationOptions();

  if (state.campus?.organizationName) {
    const bt = document.getElementById('brandTitle');
    if (bt) bt.textContent = state.campus.organizationName;
    document.title = `${state.campus.organizationName} — 2.5D Workstation Map`;
  }

  if (firstLoad) {
    mapCtrl.init(state.campus.defaultCenter, state.campus.defaultZoom);
    const firstB = state.campus.buildings?.[0];
    if (firstB) {
      state.activeFloorId = firstB.floors?.[0]?.id || null;
    }
  } else {
    if (state.focusedBuildingId && !getBuilding(state.focusedBuildingId)) {
      state.focusedBuildingId = null;
      state.activeFloorId = null;
      state.selection = null;
    }
  }

  renderAll();
}

function rebuildIndexes() {
  state.ninjaByHost.clear();
  for (const d of state.ninjaDevices) {
    if (!d.hostname) continue;
    const key = normalizeHost(d.hostname);
    state.ninjaByHost.set(key, d);
  }

  state.adBySam.clear();
  state.adByUpn.clear();
  state.adByDisplay.clear();
  for (const u of state.adUsers) {
    if (u.samAccountName) state.adBySam.set(u.samAccountName.toLowerCase(), u);
    if (u.userPrincipalName) state.adByUpn.set(u.userPrincipalName.toLowerCase(), u);
    if (u.displayName) state.adByDisplay.set(u.displayName.toLowerCase(), u);
  }

  rebuildVirtualStaleAnnexes();
}

function rebuildVirtualStaleAnnexes() {
  state.virtualAnnexes = [];
  state.virtualAnnexById = new Map();
  state.virtualAnnexByParentId = new Map();
  state.annexMatchedUnplacedHosts = new Set();

  const realBuildings = state.campus?.buildings || [];
  if (!realBuildings.length) return;

  const placedHosts = getAssignedHostnameSet();

  // Map Ninja Location / Code -> real building (matches DataStore.cs logic)
  const bldgByLoc = new Map();
  for (const b of realBuildings) {
    if (b.ninjaLocation && b.ninjaLocation.trim()) {
      bldgByLoc.set(b.ninjaLocation.trim().toLowerCase(), b);
    }
    if (b.code && b.code.trim()) {
      const ck = b.code.trim().toLowerCase();
      if (!bldgByLoc.has(ck)) bldgByLoc.set(ck, b);
    }
  }

  // Group unplaced stale Agent devices by matched building
  const unplacedStaleByBldgId = new Map();
  for (const d of state.ninjaDevices || []) {
    if (!d?.hostname) continue;
    if (d.status !== 'Stale') continue;
    if ((d.agentType || 'Agent').toLowerCase() !== 'agent') continue;
    const hKey = normalizeHost(d.hostname);
    if (!hKey || placedHosts.has(hKey) || state.annexMatchedUnplacedHosts.has(hKey)) continue;
    const locKey = String(d.locationTag || '').trim().toLowerCase();
    if (!locKey) continue;
    const targetB = bldgByLoc.get(locKey);
    if (!targetB) continue;
    if (!unplacedStaleByBldgId.has(targetB.id)) unplacedStaleByBldgId.set(targetB.id, []);
    unplacedStaleByBldgId.get(targetB.id).push(d);
    state.annexMatchedUnplacedHosts.add(hKey);
  }

  for (const b of realBuildings) {
    const items = [];

    // 1. Placed stations whose NinjaOne status is Stale
    for (const f of b.floors || []) {
      for (const st of f.stations || []) {
        const res = resolveStation(st);
        if (res.status === 'Stale') {
          items.push({
            refKind: 'placed',
            realBuildingId: b.id,
            realFloorId: f.id,
            station: st,
            sortKey: String(st.hostname || st.label || '').toLowerCase()
          });
        }
      }
    }

    // 2. Unplaced stale Agent devices matched by NinjaOne locationTag
    const unplacedList = unplacedStaleByBldgId.get(b.id) || [];
    for (const dev of unplacedList) {
      items.push({
        refKind: 'unplaced',
        parentBuildingId: b.id,
        device: dev,
        sortKey: String(dev.hostname || '').toLowerCase()
      });
    }

    if (!items.length) continue;

    items.sort((a, z) => a.sortKey.localeCompare(z.sortKey));

    const n = items.length;
    const cols = Math.max(2, Math.ceil(Math.sqrt(n * 1.4)));
    const rows = Math.max(1, Math.ceil(n / cols));
    const annexW = Math.max(10, Math.min(28, cols * 3.4 + 3));
    const annexD = Math.max(8, Math.min(24, rows * 2.5 + 3));

    const [lng, lat] = localToLngLat(
      b.origin,
      b.bearingDeg || 0,
      (b.widthMeters || 30) / 2 + 4 + annexW / 2,
      0
    );

    const usableW = Math.max(6, annexW - 3.0);
    const usableD = Math.max(4, annexD - 3.0);
    const stepX = cols > 1 ? usableW / (cols - 1) : 0;
    const stepY = rows > 1 ? usableD / (rows - 1) : 0;
    const startX = -usableW / 2;
    const startY = usableD / 2;

    const annexId = 'stale-annex-' + b.id;
    const floorId = annexId + '-f1';

    const virtualStations = items.map((item, idx) => {
      const c = idx % cols;
      const r = Math.floor(idx / cols);
      const x = Math.round((cols > 1 ? startX + c * stepX : 0) * 2) / 2;
      const y = Math.round((rows > 1 ? startY - r * stepY : 0) * 2) / 2;

      if (item.refKind === 'placed') {
        const st = item.station;
        return {
          id: st.id,
          label: st.label,
          kind: st.kind,
          hostname: st.hostname,
          assetTag: st.assetTag,
          portJack: st.portJack,
          manualUserName: st.manualUserName,
          manualTitle: st.manualTitle,
          manualDepartment: st.manualDepartment,
          manualExtension: st.manualExtension,
          preferManualUser: st.preferManualUser,
          accessories: st.accessories || [],
          notes: st.notes || '',
          x,
          y,
          rotationDeg: 0,
          _staleRef: {
            kind: 'placed',
            realBuildingId: b.id,
            realFloorId: item.realFloorId,
            stationId: st.id
          }
        };
      }

      const d = item.device;
      return {
        id: 'stale-unplaced-' + normalizeHost(d.hostname),
        label: d.displayName || d.hostname,
        kind: (d.deviceType || '').toLowerCase().includes('laptop') ? 'laptop' : 'workstation',
        hostname: d.hostname,
        assetTag: '',
        portJack: '',
        manualUserName: '',
        manualTitle: '',
        manualDepartment: '',
        manualExtension: '',
        preferManualUser: false,
        accessories: [],
        notes: '',
        x,
        y,
        rotationDeg: 0,
        _staleRef: {
          kind: 'unplaced',
          parentBuildingId: b.id,
          hostname: d.hostname
        }
      };
    });

    const hw = annexW / 2;
    const hd = annexD / 2;
    const annex = {
      id: annexId,
      isVirtualStaleAnnex: true,
      parentBuildingId: b.id,
      parentBuildingName: b.name,
      name: `${b.name} — Stale (>30d)`,
      code: `${b.code || 'SITE'} >30D`,
      ninjaLocation: '',
      address: `${n} workstation${n === 1 ? '' : 's'} offline >30 days (returns automatically when online)`,
      department: 'Virtual Stale Annex',
      color: '#d97706',
      origin: { lng, lat },
      widthMeters: annexW,
      depthMeters: annexD,
      bearingDeg: b.bearingDeg || 0,
      floorHeightMeters: 2.6,
      floors: [
        {
          id: floorId,
          level: 1,
          name: 'Stale (>30d) Offline',
          shortLabel: '>30d',
          rooms: [],
          walls: [
            { id: floorId + '-n', x1: -hw, y1: hd, x2: hw, y2: hd, thickness: 0.2, height: 1.5, kind: 'half' },
            { id: floorId + '-s', x1: -hw, y1: -hd, x2: hw, y2: -hd, thickness: 0.2, height: 1.5, kind: 'half' },
            { id: floorId + '-w', x1: -hw, y1: -hd, x2: -hw, y2: hd, thickness: 0.2, height: 1.5, kind: 'half' },
            { id: floorId + '-e', x1: hw, y1: -hd, x2: hw, y2: hd, thickness: 0.2, height: 1.5, kind: 'half' }
          ],
          stations: virtualStations
        }
      ]
    };

    state.virtualAnnexes.push(annex);
    state.virtualAnnexById.set(annex.id, annex);
    state.virtualAnnexByParentId.set(b.id, annex);
  }

  // If the user was viewing a virtual annex that cleared out (all machines back online), return to its parent building.
  if (state.focusedBuildingId && state.focusedBuildingId.startsWith('stale-annex-') && !state.virtualAnnexById.has(state.focusedBuildingId)) {
    const parentId = state.focusedBuildingId.slice('stale-annex-'.length);
    const parentB = getRealBuilding(parentId);
    state.focusedBuildingId = parentB ? parentB.id : null;
    state.activeFloorId = parentB?.floors?.[0]?.id || null;
    if (state.selection?.buildingId?.startsWith('stale-annex-')) {
      state.selection = null;
    }
  }
}

function normalizeHost(h) {
  const trimmed = String(h || '').trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.includes('.') ? trimmed.split('.')[0] : trimmed;
}

function extractSam(loggedInUser) {
  if (!loggedInUser) return '';
  let s = String(loggedInUser).trim();
  if (s.includes('\\')) s = s.split('\\').pop();
  if (s.includes('@')) s = s.split('@')[0];
  return s.toLowerCase();
}

// Extracts the friendly nickname from NinjaOne Display Names like
// "WS-101 Jane Doe" -> "Jane Doe" or "PC02 - Alex" -> "Alex"
function extractNinjaNickname(ninja) {
  if (!ninja?.displayName) return '';
  const dn = ninja.displayName.trim();
  const host = (ninja.hostname || '').trim();
  if (!host || dn.toLowerCase() === host.toLowerCase()) return '';
  if (dn.toLowerCase().startsWith(host.toLowerCase())) {
    const rest = dn.slice(host.length).replace(/^[\s\-–—:]+/, '').trim();
    return rest;
  }
  return '';
}

export function resolveStation(st) {
  const hostKey = normalizeHost(st.hostname);
  const ninja = hostKey ? state.ninjaByHost.get(hostKey) || null : null;

  let ad = null;
  if (ninja?.lastLoggedInUser) {
    const raw = ninja.lastLoggedInUser.trim().toLowerCase();
    const sam = extractSam(raw);
    ad = state.adBySam.get(sam) || state.adByUpn.get(raw) || state.adByDisplay.get(sam) || null;
  }

  const ninjaNick = extractNinjaNickname(ninja);
  const useManual = st.preferManualUser && st.manualUserName;
  let displayName = '';
  let shortPinLabel = '';
  let title = '';
  let department = '';
  let phone = '';
  let extension = '';
  let sourceLabel = '';

  if (useManual) {
    displayName = st.manualUserName;
    shortPinLabel = st.manualUserName;
    title = st.manualTitle;
    department = st.manualDepartment;
    extension = st.manualExtension;
    sourceLabel = 'Manual Override';
  } else if (ad) {
    displayName = ad.displayName;
    shortPinLabel = ad.displayName;
    title = ad.title;
    department = ad.department;
    phone = ad.phone;
    extension = ad.extension;
    sourceLabel = 'NinjaOne + AD';
  } else if (ninja) {
    const sam = extractSam(ninja.lastLoggedInUser);
    displayName = ninjaNick || (sam ? sam : ninja.displayName || ninja.hostname);
    shortPinLabel = ninjaNick || sam || ninja.hostname;
    department = ninja.locationTag || '';
    sourceLabel = 'NinjaOne';
  } else if (st.manualUserName) {
    displayName = st.manualUserName;
    shortPinLabel = st.manualUserName;
    title = st.manualTitle;
    department = st.manualDepartment;
    extension = st.manualExtension;
    sourceLabel = 'Manual Entry';
  }

  const alerts = Array.isArray(ninja?.alerts) ? ninja.alerts : [];
  return {
    ninjaDevice: ninja,
    adUser: ad,
    displayName,
    shortPinLabel,
    title,
    department,
    phone,
    extension,
    sourceLabel,
    status: ninja ? ninja.status : 'Unlinked',
    alerts,
    alertCount: alerts.length,
    needsReboot: !!ninja?.needsReboot,
    maintenanceStatus: ninja?.maintenanceStatus || ''
  };
}

function getRealBuilding(id) {
  return (state.campus?.buildings || []).find(b => b.id === id) || null;
}

function getBuilding(id) {
  return getRealBuilding(id) || state.virtualAnnexById.get(id) || null;
}

function getAllRenderBuildings() {
  return [...(state.campus?.buildings || []), ...state.virtualAnnexes];
}

function getFloor(building, floorId) {
  if (!building) return null;
  return (building.floors || []).find(f => f.id === floorId) || building.floors?.[0] || null;
}

function focusBuilding(buildingId, floorId = null, fly = true) {
  flushSave();
  const b = getBuilding(buildingId);
  if (!b) return;
  const changed = state.focusedBuildingId !== b.id;
  state.focusedBuildingId = b.id;
  const fl = floorId ? getFloor(b, floorId) : (changed ? b.floors?.[0] : getFloor(b, state.activeFloorId));
  state.activeFloorId = fl?.id || null;

  if (changed && state.selection && state.selection.buildingId !== b.id) {
    state.selection = null;
  }

  if (state.mode === 'map' && fly) {
    mapCtrl.flyToBuilding(b);
  }
  renderAll();
}

function selectFloor(floorId) {
  flushSave();
  state.activeFloorId = floorId;
  if (state.selection && state.selection.floorId && state.selection.floorId !== floorId) {
    state.selection = null;
  }
  renderAll();
}

function clearBuildingFocus() {
  flushSave();
  stopAlignBuilding();
  state.focusedBuildingId = null;
  state.selection = null;
  mapCtrl.setStackMode(false);
  document.getElementById('btnToggleStack')?.classList.remove('active');
  renderAll();
}

function setSelection(sel) {
  const hadInspector = !!state.selection;
  state.selection = sel;
  renderInspectorDrawer();
  if (state.mode === 'map') {
    mapCtrl.render(getAllRenderBuildings(), state.focusedBuildingId, state.activeFloorId, sel?.id || null);
    if (hadInspector !== !!sel) requestAnimationFrame(() => mapCtrl.resize());
  } else {
    editorCtrl.setSelected(sel ? { type: sel.type, id: sel.id } : null);
    if (hadInspector !== !!sel) requestAnimationFrame(() => editorCtrl.resize());
  }
}

function moveStation(fromBId, fromFId, stationId, toBId, toFId) {
  const fromB = getRealBuilding(fromBId);
  const fromF = getFloor(fromB, fromFId);
  const toB = getRealBuilding(toBId);
  const toF = getFloor(toB, toFId);
  if (!fromF || !toF) return;

  const idx = (fromF.stations || []).findIndex(s => s.id === stationId);
  if (idx < 0) return;
  const [st] = fromF.stations.splice(idx, 1);

  // Keep inside target building footprint
  const hw = (toB.widthMeters || 28) / 2 - 2;
  const hd = (toB.depthMeters || 18) / 2 - 2;
  st.x = Math.max(-hw, Math.min(hw, st.x));
  st.y = Math.max(-hd, Math.min(hd, st.y));

  toF.stations = toF.stations || [];
  toF.stations.push(st);

  state.focusedBuildingId = toB.id;
  state.activeFloorId = toF.id;
  state.selection = { type: 'station', buildingId: toB.id, floorId: toF.id, id: st.id };

  scheduleSave();
  renderAll();
  if (state.mode === 'map') mapCtrl.flyToLocalPoint(toB, st.x, st.y);
  toast(`Moved ${st.hostname || st.label} to ${toB.name} (${toF.shortLabel})`);
}

function placeUnplacedStaleDevice(parentBuildingId, hostname) {
  const b = getRealBuilding(parentBuildingId);
  const f = b?.floors?.[0];
  if (!b || !f || !hostname) return;

  const dev = state.ninjaByHost.get(normalizeHost(hostname));
  const st = {
    id: 'st-' + Math.random().toString(36).slice(2, 9),
    label: dev?.displayName || hostname,
    kind: (dev?.deviceType || '').toLowerCase().includes('laptop') ? 'laptop' : 'workstation',
    x: 0,
    y: 0,
    rotationDeg: 0,
    hostname,
    assetTag: '',
    portJack: '',
    manualUserName: '',
    manualTitle: '',
    manualDepartment: '',
    manualExtension: '',
    preferManualUser: false,
    accessories: [],
    notes: ''
  };

  f.stations = f.stations || [];
  f.stations.push(st);
  scheduleSave();
  renderAll();

  const annex = state.virtualAnnexByParentId.get(b.id);
  if (annex && annex.floors?.[0]) {
    focusBuilding(annex.id, annex.floors[0].id, false);
    setSelection({ type: 'station', buildingId: annex.id, floorId: annex.floors[0].id, id: st.id });
  }
  toast(`Saved ${hostname} to ${b.name} (${f.shortLabel}); it will appear on the floor plan once back online.`);
}

function setMode(mode) {
  if (state.mode === mode) return;
  flushSave();
  stopAlignBuilding();
  state.mode = mode;

  document.getElementById('btnModeMap').classList.toggle('active', mode === 'map');
  document.getElementById('btnModeEditor').classList.toggle('active', mode === 'editor');
  document.getElementById('mapStage').classList.toggle('active', mode === 'map');
  document.getElementById('editorStage').classList.toggle('active', mode === 'editor');

  if (mode === 'editor') {
    const current = getBuilding(state.focusedBuildingId);
    if (!current || current.isVirtualStaleAnnex) {
      const parentId = current?.parentBuildingId;
      const targetReal = (parentId && getRealBuilding(parentId)) || state.campus?.buildings?.[0] || null;
      state.focusedBuildingId = targetReal?.id || null;
      state.activeFloorId = targetReal?.floors?.[0]?.id || null;
      if (state.selection?.buildingId?.startsWith('stale-annex-')) state.selection = null;
    }
    const b = getRealBuilding(state.focusedBuildingId);
    if (b && !getFloor(b, state.activeFloorId)) {
      state.activeFloorId = b.floors?.[0]?.id || null;
    }
    renderAll();
    requestAnimationFrame(() => {
      editorCtrl.resize();
      editorCtrl.fitToBuilding();
    });
  } else {
    renderAll();
    requestAnimationFrame(() => mapCtrl.resize());
  }
}

function openEditorFor(buildingId, floorId, selection) {
  state.focusedBuildingId = buildingId;
  state.activeFloorId = floorId;
  state.selection = selection ? { ...selection, buildingId, floorId } : null;
  setMode('editor');
  renderAll();
}

function selectEditorTool(tool) {
  editorCtrl.setTool(tool);
  document.querySelectorAll('.tool-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === tool);
  });
}

function updateSaveBadges(status, detail = '') {
  const badges = [
    document.getElementById('saveBadge'),
    document.getElementById('editorSaveBadge')
  ].filter(Boolean);

  for (const badge of badges) {
    badge.classList.remove('saved', 'unsaved', 'saving', 'error');
    if (status === 'saving') {
      badge.classList.add('saving');
      badge.textContent = 'Saving...';
      badge.title = 'Persisting layout changes to data/campus.json...';
    } else if (status === 'unsaved') {
      badge.classList.add('unsaved');
      badge.textContent = '● Unsaved';
      badge.title = 'Unsaved edits pending — click or press Ctrl+S to save immediately';
    } else if (status === 'error') {
      badge.classList.add('error');
      badge.textContent = 'Save Failed · Retry';
      badge.title = detail ? `Save failed: ${detail}. Click to retry.` : 'Save failed — click to retry.';
    } else {
      badge.classList.add('saved');
      badge.textContent = 'Saved ✓';
      badge.title = lastSavedAt
        ? `All changes saved to data/campus.json at ${lastSavedAt.toLocaleTimeString()}`
        : 'All changes saved to data/campus.json';
    }
  }
}

function markDirty() {
  if (!saveInFlight && !saveErrorMsg) {
    updateSaveBadges('unsaved');
  }
}

function scheduleSave(immediate = false) {
  saveRevision++;
  if (!saveInFlight) {
    updateSaveBadges('unsaved');
  }
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (immediate) {
    flushSave();
    return;
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSave();
  }, 350);
}

async function flushSave(opts = {}) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (saveInFlight) return;
  if (lastSavedRevision >= saveRevision) {
    if (opts.notify) toast('All changes are already saved ✓');
    if (!saveErrorMsg) updateSaveBadges('saved');
    return;
  }
  if (!state.campus) return;

  const targetRev = saveRevision;
  saveInFlight = true;
  saveErrorMsg = '';
  updateSaveBadges('saving');

  try {
    const resp = await fetch('/api/campus', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.campus)
    });
    if (!resp.ok) {
      const errData = await readJsonSafe(resp);
      throw new Error(errData.error || `HTTP ${resp.status}`);
    }
    lastSavedRevision = Math.max(lastSavedRevision, targetRev);
    lastSavedAt = new Date();
    saveErrorMsg = '';
    saveInFlight = false;

    if (lastSavedRevision < saveRevision) {
      // More edits arrived while this save was in flight; persist immediately.
      flushSave(opts);
    } else {
      updateSaveBadges('saved');
      if (opts.notify) toast('Saved ✓');
    }
  } catch (err) {
    saveInFlight = false;
    saveErrorMsg = err?.message || 'Network error';
    updateSaveBadges('error', saveErrorMsg);
    toast(`Save failed: ${saveErrorMsg}`);
  }
}

/* ==================== RENDERING ==================== */

function renderAll(opts = {}) {
  if (!state.campus) return;
  rebuildVirtualStaleAnnexes();
  renderHeaderStats();
  renderLivePill();
  renderSidebarBuildings();
  renderSidebarUnassigned();
  renderFloorHud();
  renderEditorControls();
  if (!opts.skipInspector) {
    renderInspectorDrawer();
  }

  mapCtrl.render(
    getAllRenderBuildings(),
    state.focusedBuildingId,
    state.activeFloorId,
    state.selection?.id || null
  );

  if (state.mode === 'editor') {
    const b = getRealBuilding(state.focusedBuildingId);
    const f = getFloor(b, state.activeFloorId);
    editorCtrl.setContext(b, f, state.selection ? { type: state.selection.type, id: state.selection.id } : null);
  }
}

function renderHeaderStats() {
  const buildings = state.campus.buildings || [];
  let activeStations = 0, online = 0, totalAlerts = 0, staleInAnnex = 0;
  for (const b of buildings) {
    for (const f of b.floors || []) {
      for (const st of f.stations || []) {
        const r = resolveStation(st);
        if (r.status === 'Stale') continue;
        activeStations++;
        if (r.status === 'Online') online++;
        totalAlerts += r.alertCount || 0;
      }
    }
  }
  for (const a of state.virtualAnnexes) {
    staleInAnnex += (a.floors?.[0]?.stations || []).length;
  }
  const stalePart = staleInAnnex > 0 ? ` · ${staleInAnnex} Stale` : '';
  const alertPart = totalAlerts > 0 ? ` · ${totalAlerts} Alert${totalAlerts === 1 ? '' : 's'}` : '';
  document.getElementById('headerStats').textContent =
    `${buildings.length} Buildings · ${activeStations} Active (${online} Online${stalePart}${alertPart}) · ${state.ninjaDevices.length} Ninja · ${state.adUsers.length} AD`;
}

function renderLivePill() {
  const pill = document.getElementById('liveSyncPill');
  const txt = document.getElementById('liveSyncText');
  const btn = document.getElementById('btnQuickSync');
  if (!pill || !txt) return;

  const cfg = state.ninjaConfig;
  const hasCreds = !!(cfg?.clientId && cfg?.hasClientSecret);
  const polling = hasCreds && (cfg?.pollIntervalMinutes || 0) > 0;

  if (btn) btn.disabled = state.isSyncing || !hasCreds;

  if (state.isSyncing) {
    pill.className = 'live-pill syncing';
    txt.textContent = 'Syncing...';
    pill.title = 'NinjaOne sync in progress';
    return;
  }

  if (cfg?.lastSyncError) {
    pill.className = 'live-pill error';
    txt.textContent = 'Sync Error';
    pill.title = `NinjaOne sync error: ${cfg.lastSyncError}`;
    return;
  }

  if (polling) {
    pill.className = 'live-pill live';
    const rel = cfg.lastSyncedUtc ? formatRelativeTime(cfg.lastSyncedUtc) : 'pending';
    txt.textContent = `Live · ${rel}`;
    pill.title = `Auto-syncing every ${cfg.pollIntervalMinutes} min${cfg.lastSyncedUtc ? ' (last: ' + new Date(cfg.lastSyncedUtc).toLocaleTimeString() + ')' : ''}. Click to configure.`;
    return;
  }

  pill.className = 'live-pill off';
  if (hasCreds && cfg?.lastSyncedUtc) {
    txt.textContent = `Manual · ${formatRelativeTime(cfg.lastSyncedUtc)}`;
    pill.title = 'Connected to NinjaOne (auto-sync off). Click to configure.';
  } else {
    txt.textContent = hasCreds ? 'API Ready' : 'Live Sync Off';
    pill.title = 'Click to configure live NinjaOne API v2 sync.';
  }
}

function formatRelativeTime(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const sec = Math.floor(ms / 1000);
  if (sec < 15) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

function renderSidebarBuildings() {
  const list = document.getElementById('buildingList');
  list.innerHTML = '';

  for (const b of state.campus.buildings || []) {
    const isFocused = b.id === state.focusedBuildingId;
    const annex = state.virtualAnnexByParentId.get(b.id) || null;
    const isAnnexFocused = !!annex && annex.id === state.focusedBuildingId;
    let deskCount = 0, onlineCount = 0, alertCount = 0;
    for (const f of b.floors || []) {
      for (const st of f.stations || []) {
        const r = resolveStation(st);
        if (r.status === 'Stale') continue;
        deskCount++;
        if (r.status === 'Online') onlineCount++;
        alertCount += r.alertCount || 0;
      }
    }
    const sortedFloors = [...(b.floors || [])].sort((a, z) => a.level - z.level);

    const alertBadge = alertCount > 0
      ? ` · <span class="pill pill-alert" style="font-size:10px;padding:1px 6px;">${alertCount} alert${alertCount === 1 ? '' : 's'}</span>`
      : '';
    const staleCount = annex ? (annex.floors?.[0]?.stations || []).length : 0;
    const staleRowHtml = annex
      ? `<button class="bldg-stale-row ${isAnnexFocused ? 'active' : ''}" data-stale-annex="${esc(annex.id)}" type="button" title="View workstations offline >30 days in virtual annex">
           <span>Stale (&gt;30d) Annex</span>
           <span>${staleCount} →</span>
         </button>`
      : '';

    const card = document.createElement('div');
    card.className = 'bldg-card' + (isFocused ? ' active' : '');
    card.innerHTML = `
      <div class="bldg-card-head">
        <div class="bldg-name"><span class="color-dot" style="background:${b.color || '#2563eb'}"></span>${esc(b.name)}</div>
        <span class="bldg-code">${esc(b.ninjaLocation || b.code)}</span>
      </div>
      <div class="bldg-addr">${esc(b.address || b.department || '')}</div>
      <div class="bldg-meta">
        <span class="bldg-counts">${deskCount} active${deskCount ? ` · ${onlineCount} online` : ''}${alertBadge}</span>
        <div class="mini-floor-row">
          ${sortedFloors.map(f => `<button class="mini-floor-btn ${isFocused && state.activeFloorId === f.id ? 'active' : ''}" data-fl="${esc(f.id)}" type="button">${esc(f.shortLabel)}</button>`).join('')}
          <button class="mini-floor-btn" data-gear="1" type="button" title="Building settings">⚙</button>
        </div>
      </div>
      ${staleRowHtml}
    `;

    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      focusBuilding(b.id, null, true);
    });

    card.querySelectorAll('[data-fl]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        focusBuilding(b.id, btn.dataset.fl, true);
      });
    });

    card.querySelector('[data-gear]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      focusBuilding(b.id, null, true);
      setSelection({ type: 'building', buildingId: b.id, id: b.id });
    });

    card.querySelector('[data-stale-annex]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.mode !== 'map') setMode('map');
      const flId = annex?.floors?.[0]?.id || null;
      focusBuilding(annex.id, flId, true);
    });

    list.appendChild(card);
  }
}

function getAssignedHostnameSet() {
  const used = new Set();
  for (const b of state.campus?.buildings || []) {
    for (const f of b.floors || []) {
      for (const st of f.stations || []) {
        if (st.hostname) used.add(normalizeHost(st.hostname));
      }
    }
  }
  return used;
}

function populateUnassignedLocationOptions() {
  const sel = document.getElementById('unassignedLocFilter');
  if (!sel) return;
  const prev = sel.value;
  const locs = [...new Set(state.ninjaDevices.map(d => d.locationTag).filter(Boolean))].sort();
  sel.innerHTML = `<option value="">All Locations</option>` +
    locs.map(l => `<option value="${esc(l)}">${esc(l)}</option>`).join('');
  sel.value = prev;
}

function renderSidebarUnassigned() {
  const list = document.getElementById('unassignedList');
  const filter = (document.getElementById('unassignedFilter')?.value || '').trim().toLowerCase();
  const locFilter = document.getElementById('unassignedLocFilter')?.value || '';
  const typeFilter = document.getElementById('unassignedTypeFilter')?.value || '';

  const used = getAssignedHostnameSet();
  const unassigned = state.ninjaDevices.filter(d => {
    const key = normalizeHost(d.hostname);
    return !used.has(key) && !state.annexMatchedUnplacedHosts.has(key);
  });

  document.getElementById('unassignedCountBadge').textContent = String(unassigned.length);

  const filtered = unassigned.filter(d => {
    if (locFilter && (d.locationTag || '') !== locFilter) return false;
    if (typeFilter && (d.agentType || 'Agent') !== typeFilter) return false;
    if (filter) {
      const sam = extractSam(d.lastLoggedInUser);
      const ad = state.adBySam.get(sam);
      const hay = `${d.hostname} ${d.displayName} ${d.lastLoggedInUser} ${ad?.displayName || ''} ${d.model} ${d.locationTag} ${d.serialNumber}`.toLowerCase();
      if (!hay.includes(filter)) return false;
    }
    return true;
  });

  list.innerHTML = '';
  if (!filtered.length) {
    list.innerHTML = `<div class="muted" style="padding:8px;">${unassigned.length ? 'No matching unassigned devices.' : 'All imported NinjaOne devices are placed on the map!'}</div>`;
    return;
  }

  for (const d of filtered) {
    const sam = extractSam(d.lastLoggedInUser);
    const ad = state.adBySam.get(sam);
    const nick = extractNinjaNickname(d);
    const userLabel = ad?.displayName || nick || d.lastLoggedInUser || d.deviceType || 'No logged-in user';
    const pillCls =
      d.status === 'Online' ? 'pill-online' :
      d.status === 'Offline' ? 'pill-offline' :
      d.status === 'Stale' ? 'pill-stale' : 'pill-neutral';

    const card = document.createElement('div');
    card.className = 'device-card';
    card.draggable = true;
    card.innerHTML = `
      <div class="card-row">
        <div class="card-title mono">${esc(d.hostname)}</div>
        <span class="pill ${pillCls}">${esc(d.status)}</span>
      </div>
      <div class="card-sub">${esc(userLabel)}${d.locationTag ? ' · ' + esc(d.locationTag) : ''}</div>
      <div class="card-row" style="margin-top:6px;">
        <span class="muted">${esc(d.model || d.deviceType || '')}</span>
        <button class="btn btn-ghost btn-xs" type="button">Place</button>
      </div>
    `;

    card.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/x-hostname', d.hostname);
      e.dataTransfer.setData('text/plain', d.hostname);
    });

    card.querySelector('button').addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.mode !== 'editor') setMode('editor');
      editorCtrl.handleDropHostname(d.hostname, 0, 0);
    });

    list.appendChild(card);
  }
}

function renderFloorHud() {
  const hud = document.getElementById('floorHud');
  const b = getBuilding(state.focusedBuildingId);
  if (!b || state.mode !== 'map') {
    hud.classList.add('hidden');
    return;
  }
  hud.classList.remove('hidden');
  const isAnnex = !!b.isVirtualStaleAnnex;
  hud.classList.toggle('stale-annex-hud', isAnnex);
  document.getElementById('floorHudTitle').textContent = b.name;
  document.getElementById('floorHudAddr').textContent = b.address || b.department || '';

  const stackBtn = document.getElementById('btnToggleStack');
  const alignBtn = document.getElementById('btnAlignBuilding');
  const editBtn = document.getElementById('btnEditThisFloor');
  if (stackBtn) stackBtn.classList.toggle('hidden', isAnnex);
  if (alignBtn) alignBtn.classList.toggle('hidden', isAnnex);
  if (editBtn) editBtn.classList.toggle('hidden', isAnnex);

  const wrap = document.getElementById('floorButtons');
  wrap.innerHTML = '';
  const sorted = [...(b.floors || [])].sort((a, z) => z.level - a.level);
  for (const f of sorted) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'floor-pill' + (f.id === state.activeFloorId ? ' active' : '');
    const stCount = isAnnex
      ? (f.stations || []).length
      : (f.stations || []).filter(st => resolveStation(st)?.status !== 'Stale').length;
    btn.textContent = `${f.shortLabel} (${stCount})`;
    btn.addEventListener('click', () => selectFloor(f.id));
    wrap.appendChild(btn);
  }
}

function renderEditorControls() {
  const bSel = document.getElementById('editorBuildingSelect');
  const fSel = document.getElementById('editorFloorSelect');
  if (!bSel || !fSel) return;

  bSel.innerHTML = (state.campus.buildings || [])
    .map(b => `<option value="${esc(b.id)}" ${b.id === state.focusedBuildingId ? 'selected' : ''}>${esc(b.name)}</option>`)
    .join('');

  const b = getRealBuilding(state.focusedBuildingId) || state.campus.buildings?.[0];
  if (b) {
    const sorted = [...(b.floors || [])].sort((a, z) => a.level - z.level);
    fSel.innerHTML = sorted
      .map(f => {
        const activeCount = (f.stations || []).filter(st => resolveStation(st)?.status !== 'Stale').length;
        return `<option value="${esc(f.id)}" ${f.id === state.activeFloorId ? 'selected' : ''}>${esc(f.shortLabel)} — ${esc(f.name)} (${activeCount})</option>`;
      })
      .join('');
    syncTracingBar(getFloor(b, state.activeFloorId));
  }
}

function syncTracingBar(floor) {
  const tr = floor?.tracingImage;
  document.getElementById('tracingFileName').textContent =
    tr?.url ? `Loaded: ${tr.fileName || tr.url}` : 'No image loaded (tip: snap a hallway fire-exit map or rough hand sketch)';
  document.getElementById('tracingVisible').checked = tr ? tr.visible !== false : true;
  document.getElementById('tracingOpacity').value = tr?.opacity ?? 0.45;
  document.getElementById('tracingScale').value = tr?.scale ?? 1;
  document.getElementById('tracingOffsetX').value = tr?.offsetX ?? 0;
  document.getElementById('tracingOffsetY').value = tr?.offsetY ?? 0;
  document.getElementById('tracingRotate').value = tr?.rotationDeg ?? 0;
}

function renderInspectorDrawer() {
  const drawer = document.getElementById('inspector');
  const body = document.getElementById('inspectorBody');
  const titleEl = document.getElementById('inspectorHeadTitle');

  if (!state.selection) {
    drawer.classList.add('hidden');
    return;
  }

  drawer.classList.remove('hidden');
  renderInspector(body, titleEl, state, { selection: state.selection }, {
    getBuilding,
    resolveStation,
    moveStation,
    placeUnplacedStaleDevice,
    onDirty: () => markDirty(),
    onMutate: () => {
      scheduleSave();
      renderAll();
    },
    clearSelection: () => setSelection(null),
    openEditorFor,
    addFloor: (bId) => addFloorToBuilding(bId),
    deleteFloor: (bId, fId) => {
      const b = getRealBuilding(bId);
      if (!b || (b.floors || []).length <= 1) return;
      b.floors = b.floors.filter(f => f.id !== fId);
      if (state.activeFloorId === fId) {
        state.activeFloorId = b.floors[0]?.id || null;
      }
      if (state.selection?.floorId === fId) state.selection = null;
      scheduleSave();
      renderAll();
      toast('Deleted floor');
    },
    startAlignBuilding: (bId) => {
      if (state.mode !== 'map') setMode('map');
      startAlignBuilding(bId);
    },
    flyToBuilding: (bId) => {
      const b = getBuilding(bId);
      if (b && state.mode === 'map') mapCtrl.flyToBuilding(b);
    },
    deleteBuilding: (bId) => {
      state.campus.buildings = state.campus.buildings.filter(x => x.id !== bId);
      state.focusedBuildingId = null;
      state.activeFloorId = null;
      state.selection = null;
      scheduleSave();
      renderAll();
      toast('Deleted building');
    },
    toast
  });
}

/* ==================== BUILDING & FLOOR MANAGEMENT ==================== */

function createNewBuildingAt(lng, lat) {
  document.getElementById('placeBuildingBanner').classList.add('hidden');
  const num = (state.campus.buildings || []).length + 1;
  const bId = 'bldg-' + Math.random().toString(36).slice(2, 8);
  const fId = 'fl-' + Math.random().toString(36).slice(2, 8);
  const w = 26, d = 18;
  const hw = w / 2, hd = d / 2;

  const newB = {
    id: bId,
    name: `New Building ${num}`,
    code: `B${num}`,
    ninjaLocation: '',
    address: '',
    department: '',
    color: '#0284c7',
    notes: '',
    origin: { lng, lat },
    widthMeters: w,
    depthMeters: d,
    bearingDeg: 0,
    floorHeightMeters: 3.8,
    floors: [
      {
        id: fId,
        level: 1,
        name: 'Floor 1',
        shortLabel: '1F',
        rooms: [],
        walls: [
          { id: fId + '-n', x1: -hw, y1: hd, x2: hw, y2: hd, thickness: 0.24, height: 2.7, kind: 'exterior' },
          { id: fId + '-s', x1: -hw, y1: -hd, x2: hw, y2: -hd, thickness: 0.24, height: 2.7, kind: 'exterior' },
          { id: fId + '-w', x1: -hw, y1: -hd, x2: -hw, y2: hd, thickness: 0.24, height: 2.7, kind: 'exterior' },
          { id: fId + '-e', x1: hw, y1: -hd, x2: hw, y2: hd, thickness: 0.24, height: 2.7, kind: 'exterior' }
        ],
        stations: []
      }
    ]
  };

  state.campus.buildings.push(newB);
  focusBuilding(bId, fId, true);
  setSelection({ type: 'building', buildingId: bId, id: bId });
  scheduleSave();
  startAlignBuilding(bId);
  toast('Building placed — align roof size & rotation on satellite!');
}

function addFloorToBuilding(buildingId) {
  const b = getBuilding(buildingId);
  if (!b) return;
  const maxLvl = (b.floors || []).reduce((m, f) => Math.max(m, f.level), 0);
  const nextLvl = maxLvl + 1;
  const name = prompt(`Name for Level ${nextLvl}:`, `Floor ${nextLvl}`);
  if (name === null) return;

  const fId = 'fl-' + Math.random().toString(36).slice(2, 8);
  const hw = (b.widthMeters || 28) / 2;
  const hd = (b.depthMeters || 18) / 2;
  b.floors.push({
    id: fId,
    level: nextLvl,
    name: name.trim() || `Floor ${nextLvl}`,
    shortLabel: `${nextLvl}F`,
    rooms: [],
    walls: [
      { id: fId + '-n', x1: -hw, y1: hd, x2: hw, y2: hd, thickness: 0.24, height: 2.7, kind: 'exterior' },
      { id: fId + '-s', x1: -hw, y1: -hd, x2: hw, y2: -hd, thickness: 0.24, height: 2.7, kind: 'exterior' },
      { id: fId + '-w', x1: -hw, y1: -hd, x2: -hw, y2: hd, thickness: 0.24, height: 2.7, kind: 'exterior' },
      { id: fId + '-e', x1: hw, y1: -hd, x2: hw, y2: hd, thickness: 0.24, height: 2.7, kind: 'exterior' }
    ],
    stations: []
  });

  state.activeFloorId = fId;
  scheduleSave();
  renderAll();
  toast(`Added ${name || 'Floor ' + nextLvl}`);
}

function startAlignBuilding(buildingId) {
  const b = getBuilding(buildingId);
  if (!b) return;
  state.aligningBuildingId = b.id;

  const panel = document.getElementById('alignPanel');
  panel.classList.remove('hidden');

  const wInput = document.getElementById('alignWidth');
  const dInput = document.getElementById('alignDepth');
  const rInput = document.getElementById('alignBearing');
  const updateLabels = () => {
    document.getElementById('alignWidthVal').textContent = `${b.widthMeters}m`;
    document.getElementById('alignDepthVal').textContent = `${b.depthMeters}m`;
    document.getElementById('alignBearingVal').textContent = `${Math.round(b.bearingDeg || 0)}°`;
  };
  wInput.value = b.widthMeters;
  dInput.value = b.depthMeters;
  rInput.value = Math.round(b.bearingDeg || 0);
  updateLabels();

  wInput.oninput = () => { b.widthMeters = Number(wInput.value); updateLabels(); renderAll(); scheduleSave(); };
  dInput.oninput = () => { b.depthMeters = Number(dInput.value); updateLabels(); renderAll(); scheduleSave(); };
  rInput.oninput = () => { b.bearingDeg = Number(rInput.value); updateLabels(); renderAll(); scheduleSave(); };

  mapCtrl.startAligningBuilding(b, (lng, lat) => {
    b.origin = { lng, lat };
    rebuildVirtualStaleAnnexes();
    mapCtrl.render(getAllRenderBuildings(), state.focusedBuildingId, state.activeFloorId, state.selection?.id || null);
    scheduleSave();
  });
}

function stopAlignBuilding() {
  if (!state.aligningBuildingId) return;
  state.aligningBuildingId = null;
  document.getElementById('alignPanel').classList.add('hidden');
  mapCtrl.stopAligningBuilding();
}

/* ==================== GLOBAL SEARCH ==================== */

function runGlobalSearch(query) {
  const resultsEl = document.getElementById('searchResults');
  const q = query.trim().toLowerCase();
  if (!q) {
    resultsEl.classList.add('hidden');
    return;
  }

  const hits = [];
  for (const b of state.campus?.buildings || []) {
    if (`${b.name} ${b.code} ${b.ninjaLocation} ${b.address} ${b.department}`.toLowerCase().includes(q)) {
      hits.push({
        title: b.name,
        sub: b.address || b.department,
        tag: 'Building',
        tagClass: '',
        action: () => focusBuilding(b.id, null, true)
      });
    }

    for (const f of b.floors || []) {
      for (const st of f.stations || []) {
        const res = resolveStation(st);
        if (res.status === 'Stale') continue;
        const nj = res.ninjaDevice;
        const accStr = (st.accessories || []).map(a => `${a.type} ${a.label} ${a.model}`).join(' ');
        const hay = `${st.label} ${st.hostname} ${st.assetTag} ${res.displayName} ${res.title} ${res.department} ${nj?.displayName || ''} ${nj?.lastLoggedInUser || ''} ${nj?.ipAddress || ''} ${nj?.serialNumber || ''} ${nj?.model || ''} ${accStr}`.toLowerCase();
        if (hay.includes(q)) {
          hits.push({
            title: res.displayName && res.displayName !== st.hostname
              ? `${res.displayName} (${st.hostname || st.label})`
              : (st.hostname || st.label),
            sub: `${b.name} · ${f.shortLabel}${nj?.lastLoggedInUser ? ' · ' + nj.lastLoggedInUser : ''}${nj?.ipAddress ? ' · ' + nj.ipAddress : ''}`,
            tag: nj?.status || 'Station',
            tagClass: 'station',
            action: () => {
              focusBuilding(b.id, f.id, false);
              if (state.mode === 'map') mapCtrl.flyToLocalPoint(b, st.x, st.y);
              setSelection({ type: 'station', buildingId: b.id, floorId: f.id, id: st.id });
            }
          });
        }
      }
    }
  }

  // Also search virtual Stale (>30d) Annex workstations
  for (const annex of state.virtualAnnexes) {
    const f = annex.floors?.[0];
    if (!f) continue;
    for (const st of f.stations || []) {
      const res = resolveStation(st);
      const nj = res.ninjaDevice;
      const hay = `${st.label} ${st.hostname} ${res.displayName} ${res.title} ${res.department} ${nj?.displayName || ''} ${nj?.lastLoggedInUser || ''} ${nj?.ipAddress || ''} ${nj?.serialNumber || ''} ${nj?.model || ''} stale`.toLowerCase();
      if (hay.includes(q)) {
        hits.push({
          title: res.displayName && res.displayName !== st.hostname
            ? `${res.displayName} (${st.hostname || st.label})`
            : (st.hostname || st.label),
          sub: `${annex.parentBuildingName} · Stale (>30d) Annex${nj?.lastContact ? ' · Last: ' + nj.lastContact : ''}`,
          tag: 'Stale (>30d)',
          tagClass: 'unassigned',
          action: () => {
            if (state.mode !== 'map') setMode('map');
            focusBuilding(annex.id, f.id, false);
            mapCtrl.flyToLocalPoint(annex, st.x, st.y);
            setSelection({ type: 'station', buildingId: annex.id, floorId: f.id, id: st.id });
          }
        });
      }
    }
  }

  // Also search unassigned Ninja devices (excluding those shown in a Stale Annex)
  const used = getAssignedHostnameSet();
  for (const d of state.ninjaDevices) {
    const hKey = normalizeHost(d.hostname);
    if (used.has(hKey) || state.annexMatchedUnplacedHosts.has(hKey)) continue;
    const ad = state.adBySam.get(extractSam(d.lastLoggedInUser));
    const hay = `${d.hostname} ${d.displayName} ${d.lastLoggedInUser} ${ad?.displayName || ''} ${d.model} ${d.ipAddress} ${d.serialNumber} ${d.locationTag}`.toLowerCase();
    if (hay.includes(q)) {
      hits.push({
        title: `${d.displayName || d.hostname}`,
        sub: `Unassigned · ${d.locationTag || 'Unknown'} · ${d.lastLoggedInUser || d.model || ''}`,
        tag: 'Unassigned',
        tagClass: 'unassigned',
        action: () => {
          document.querySelector('.sidebar-tab[data-tab="unassigned"]')?.click();
          document.getElementById('unassignedFilter').value = d.hostname;
          document.getElementById('unassignedLocFilter').value = '';
          document.getElementById('unassignedTypeFilter').value = '';
          renderSidebarUnassigned();
        }
      });
    }
  }

  resultsEl.innerHTML = '';
  if (!hits.length) {
    resultsEl.innerHTML = `<div class="search-item"><span class="muted">No matches for "${esc(query)}"</span></div>`;
  } else {
    for (const h of hits.slice(0, 16)) {
      const row = document.createElement('div');
      row.className = 'search-item';
      row.innerHTML = `
        <div class="search-item-main">
          <div class="search-item-title">${esc(h.title)}</div>
          <div class="search-item-sub">${esc(h.sub)}</div>
        </div>
        <span class="search-tag ${h.tagClass}">${esc(h.tag)}</span>
      `;
      row.addEventListener('click', () => {
        resultsEl.classList.add('hidden');
        h.action();
      });
      resultsEl.appendChild(row);
    }
  }
  resultsEl.classList.remove('hidden');
}

/* ==================== GLOBAL UI WIRING ==================== */

function bindGlobalUi() {
  document.getElementById('btnModeMap').addEventListener('click', () => setMode('map'));
  document.getElementById('btnModeEditor').addEventListener('click', () => setMode('editor'));
  document.getElementById('btnEditorDone').addEventListener('click', () => setMode('map'));

  document.getElementById('btnLabelHost')?.addEventListener('click', () => setLabelMode('hostname'));
  document.getElementById('btnLabelUser')?.addEventListener('click', () => setLabelMode('username'));

  document.getElementById('saveBadge')?.addEventListener('click', () => flushSave({ notify: true }));
  document.getElementById('editorSaveBadge')?.addEventListener('click', () => flushSave({ notify: true }));

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      flushSave({ notify: true });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && lastSavedRevision < saveRevision) {
      flushSave();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (lastSavedRevision < saveRevision || saveInFlight) {
      try {
        fetch('/api/campus', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(state.campus),
          keepalive: true
        });
      } catch {
        // Ignore keepalive errors during unload.
      }
      e.preventDefault();
      e.returnValue = '';
    }
  });

  document.getElementById('liveSyncPill')?.addEventListener('click', () => {
    importModalCtrl?.openTab('mtab-ninja-api');
  });

  document.getElementById('btnQuickSync')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnQuickSync');
    if (btn) btn.disabled = true;
    state.isSyncing = true;
    renderLivePill();
    try {
      const resp = await fetch('/api/ninja/sync?mode=merge', { method: 'POST' });
      const data = await readJsonSafe(resp);
      if (!resp.ok) throw new Error(data.error || `Sync failed (HTTP ${resp.status})`);
      await refreshLiveDataOnly();
      toast(`NinjaOne synced: ${data.totalCount} devices, ${data.activeAlertCount || 0} alerts`);
    } catch (err) {
      toast(err.message || 'NinjaOne sync failed');
    } finally {
      state.isSyncing = false;
      renderLivePill();
    }
  });

  document.querySelectorAll('.sidebar-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.sidebar-tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.sidebar-panel').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      const id = 'sidebarTab' + tab.dataset.tab.charAt(0).toUpperCase() + tab.dataset.tab.slice(1);
      document.getElementById(id)?.classList.add('active');
    });
  });

  document.getElementById('unassignedFilter')?.addEventListener('input', () => renderSidebarUnassigned());
  document.getElementById('unassignedLocFilter')?.addEventListener('change', () => renderSidebarUnassigned());
  document.getElementById('unassignedTypeFilter')?.addEventListener('change', () => renderSidebarUnassigned());

  document.getElementById('btnAddBuilding').addEventListener('click', () => {
    if (state.mode !== 'map') setMode('map');
    stopAlignBuilding();
    document.getElementById('placeBuildingBanner').classList.remove('hidden');
    mapCtrl.startPlacingNewBuilding();
  });
  document.getElementById('btnCancelPlaceBuilding').addEventListener('click', () => {
    document.getElementById('placeBuildingBanner').classList.add('hidden');
    mapCtrl.cancelPlacingNewBuilding();
  });
  document.getElementById('btnResetView').addEventListener('click', () => {
    if (state.mode !== 'map') setMode('map');
    clearBuildingFocus();
    mapCtrl.flyToTown(state.campus);
  });

  document.getElementById('btnToggle3D').addEventListener('click', (e) => {
    const on = !e.currentTarget.classList.contains('active');
    e.currentTarget.classList.toggle('active', on);
    mapCtrl.set3D(on);
  });

  document.getElementById('btnCloseFocus').addEventListener('click', () => clearBuildingFocus());
  document.getElementById('btnToggleStack').addEventListener('click', (e) => {
    const on = !e.currentTarget.classList.contains('active');
    e.currentTarget.classList.toggle('active', on);
    mapCtrl.setStackMode(on);
  });
  document.getElementById('btnAlignBuilding').addEventListener('click', () => {
    if (state.focusedBuildingId) startAlignBuilding(state.focusedBuildingId);
  });
  document.getElementById('btnEditThisFloor').addEventListener('click', () => {
    if (state.focusedBuildingId) openEditorFor(state.focusedBuildingId, state.activeFloorId, null);
  });

  document.getElementById('btnCloseAlign').addEventListener('click', stopAlignBuilding);
  document.getElementById('btnDoneAlign').addEventListener('click', stopAlignBuilding);
  document.getElementById('btnCloseInspector').addEventListener('click', () => setSelection(null));

  document.getElementById('editorBuildingSelect').addEventListener('change', (e) => {
    focusBuilding(e.target.value, null, false);
  });
  document.getElementById('editorFloorSelect').addEventListener('change', (e) => {
    selectFloor(e.target.value);
  });
  document.getElementById('btnEditorAddFloor').addEventListener('click', () => {
    if (state.focusedBuildingId) addFloorToBuilding(state.focusedBuildingId);
  });

  document.querySelectorAll('.tool-btn').forEach(btn => {
    btn.addEventListener('click', () => selectEditorTool(btn.dataset.tool));
  });
  document.getElementById('editorSnapSelect').addEventListener('change', (e) => {
    editorCtrl.setSnap(e.target.value);
  });
  document.getElementById('btnEditorUndo').addEventListener('click', () => editorCtrl.undo());
  document.getElementById('btnEditorDelete').addEventListener('click', () => editorCtrl.deleteSelected());
  document.getElementById('btnEditorZoomIn').addEventListener('click', () => editorCtrl.zoomBy(1.2));
  document.getElementById('btnEditorZoomOut').addEventListener('click', () => editorCtrl.zoomBy(0.83));
  document.getElementById('btnEditorZoomFit').addEventListener('click', () => editorCtrl.fitToBuilding());

  // Tracing Image Overlay Drawer
  const tracingBar = document.getElementById('tracingBar');
  document.getElementById('btnEditorTracing').addEventListener('click', () => tracingBar.classList.toggle('hidden'));
  document.getElementById('btnCloseTracing').addEventListener('click', () => tracingBar.classList.add('hidden'));

  document.getElementById('tracingFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    const b = getBuilding(state.focusedBuildingId);
    const f = getFloor(b, state.activeFloorId);
    if (!file || !f) return;

    const fd = new FormData();
    fd.append('file', file);
    try {
      const resp = await fetch('/api/uploads/tracing', { method: 'POST', body: fd });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Upload failed');
      f.tracingImage = {
        url: data.url,
        fileName: data.fileName,
        opacity: 0.45,
        scale: 1.0,
        offsetX: 0,
        offsetY: 0,
        rotationDeg: 0,
        visible: true
      };
      syncTracingBar(f);
      editorCtrl.syncTracingImage();
      editorCtrl.draw();
      scheduleSave();
      toast('Reference image loaded — trace rooms & walls over it!');
    } catch (err) {
      toast(err.message);
    }
    e.target.value = '';
  });

  const bindTracingProp = (elId, prop, parseFn) => {
    document.getElementById(elId)?.addEventListener('input', (e) => {
      const b = getBuilding(state.focusedBuildingId);
      const f = getFloor(b, state.activeFloorId);
      if (!f?.tracingImage) return;
      f.tracingImage[prop] = parseFn(e.target);
      editorCtrl.draw();
      scheduleSave();
    });
  };
  bindTracingProp('tracingVisible', 'visible', el => el.checked);
  bindTracingProp('tracingOpacity', 'opacity', el => Number(el.value));
  bindTracingProp('tracingScale', 'scale', el => Number(el.value));
  bindTracingProp('tracingOffsetX', 'offsetX', el => Number(el.value));
  bindTracingProp('tracingOffsetY', 'offsetY', el => Number(el.value));
  bindTracingProp('tracingRotate', 'rotationDeg', el => Number(el.value));

  document.getElementById('btnClearTracing').addEventListener('click', () => {
    const b = getBuilding(state.focusedBuildingId);
    const f = getFloor(b, state.activeFloorId);
    if (!f) return;
    f.tracingImage = null;
    syncTracingBar(f);
    editorCtrl.syncTracingImage();
    editorCtrl.draw();
    scheduleSave();
    toast('Removed tracing overlay');
  });

  const searchInput = document.getElementById('globalSearch');
  const resultsEl = document.getElementById('searchResults');
  searchInput.addEventListener('input', () => runGlobalSearch(searchInput.value));
  searchInput.addEventListener('focus', () => {
    if (searchInput.value.trim()) runGlobalSearch(searchInput.value);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) resultsEl.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      searchInput.focus();
    }
  });
}

function toast(message) {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function readJsonSafe(resp) {
  const text = await resp.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: text.slice(0, 200) || `HTTP ${resp.status}` };
  }
}
