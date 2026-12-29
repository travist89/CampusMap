import { MapViewController } from './mapView.js';
import { FloorEditorController } from './floorEditor.js';
import { renderInspector } from './inspector.js';
import { initImportModal, populateNinjaConfig } from './importModal.js';

const state = {
  campus: null,
  ninjaDevices: [],
  adUsers: [],
  ninjaConfig: null,

  ninjaByHost: new Map(),
  adBySam: new Map(),
  adByUpn: new Map(),
  adByDisplay: new Map(),

  mode: 'map', // 'map' | 'editor'
  focusedBuildingId: null,
  activeFloorId: null,
  selection: null, // { type: 'station'|'room'|'wall'|'building', buildingId, floorId?, id }
  aligningBuildingId: null,
  isSyncing: false
};

let mapCtrl;
let editorCtrl;
let importModalCtrl;
let saveTimer = null;
let liveEventSource = null;

document.addEventListener('DOMContentLoaded', () => {
  bootstrap();
});

async function bootstrap() {
  initControllers();
  bindGlobalUi();
  await loadSnapshot(true);
  connectLiveEvents();
  setInterval(() => renderLivePill(), 15000);
}

function initControllers() {
  mapCtrl = new MapViewController('map', {
    resolveStation,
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
    if (!saveTimer && snap.campus) {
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

function getBuilding(id) {
  return (state.campus?.buildings || []).find(b => b.id === id) || null;
}

function getFloor(building, floorId) {
  if (!building) return null;
  return (building.floors || []).find(f => f.id === floorId) || building.floors?.[0] || null;
}

function focusBuilding(buildingId, floorId = null, fly = true) {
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
  state.activeFloorId = floorId;
  if (state.selection && state.selection.floorId && state.selection.floorId !== floorId) {
    state.selection = null;
  }
  renderAll();
}

function clearBuildingFocus() {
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
    mapCtrl.render(state.campus, state.focusedBuildingId, state.activeFloorId, sel?.id || null);
    if (hadInspector !== !!sel) requestAnimationFrame(() => mapCtrl.resize());
  } else {
    editorCtrl.setSelected(sel ? { type: sel.type, id: sel.id } : null);
    if (hadInspector !== !!sel) requestAnimationFrame(() => editorCtrl.resize());
  }
}

function moveStation(fromBId, fromFId, stationId, toBId, toFId) {
  const fromB = getBuilding(fromBId);
  const fromF = getFloor(fromB, fromFId);
  const toB = getBuilding(toBId);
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

function setMode(mode) {
  if (state.mode === mode) return;
  stopAlignBuilding();
  state.mode = mode;

  document.getElementById('btnModeMap').classList.toggle('active', mode === 'map');
  document.getElementById('btnModeEditor').classList.toggle('active', mode === 'editor');
  document.getElementById('mapStage').classList.toggle('active', mode === 'map');
  document.getElementById('editorStage').classList.toggle('active', mode === 'editor');

  if (mode === 'editor') {
    if (!state.focusedBuildingId && state.campus?.buildings?.length) {
      state.focusedBuildingId = state.campus.buildings[0].id;
    }
    const b = getBuilding(state.focusedBuildingId);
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

function scheduleSave() {
  const badge = document.getElementById('saveBadge');
  badge.textContent = 'Saving...';
  badge.className = 'save-badge saving';

  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const resp = await fetch('/api/campus', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state.campus)
      });
      if (!resp.ok) throw new Error('Save failed');
      badge.textContent = 'Saved';
      badge.className = 'save-badge saved';
    } catch {
      badge.textContent = 'Save Error';
      badge.className = 'save-badge error';
    }
  }, 400);
}

/* ==================== RENDERING ==================== */

function renderAll(opts = {}) {
  if (!state.campus) return;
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
    state.campus,
    state.focusedBuildingId,
    state.activeFloorId,
    state.selection?.id || null
  );

  if (state.mode === 'editor') {
    const b = getBuilding(state.focusedBuildingId);
    const f = getFloor(b, state.activeFloorId);
    editorCtrl.setContext(b, f, state.selection ? { type: state.selection.type, id: state.selection.id } : null);
  }
}

function renderHeaderStats() {
  const buildings = state.campus.buildings || [];
  let stations = 0, online = 0, totalAlerts = 0;
  for (const b of buildings) {
    for (const f of b.floors || []) {
      for (const st of f.stations || []) {
        stations++;
        const r = resolveStation(st);
        if (r.status === 'Online') online++;
        totalAlerts += r.alertCount || 0;
      }
    }
  }
  const alertPart = totalAlerts > 0 ? ` · ${totalAlerts} Alert${totalAlerts === 1 ? '' : 's'}` : '';
  document.getElementById('headerStats').textContent =
    `${buildings.length} Buildings · ${stations} Placed (${online} Online${alertPart}) · ${state.ninjaDevices.length} Ninja · ${state.adUsers.length} AD`;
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
    let deskCount = 0, onlineCount = 0, alertCount = 0;
    for (const f of b.floors || []) {
      for (const st of f.stations || []) {
        deskCount++;
        const r = resolveStation(st);
        if (r.status === 'Online') onlineCount++;
        alertCount += r.alertCount || 0;
      }
    }
    const sortedFloors = [...(b.floors || [])].sort((a, z) => a.level - z.level);

    const alertBadge = alertCount > 0
      ? ` · <span class="pill pill-alert" style="font-size:10px;padding:1px 6px;">${alertCount} alert${alertCount === 1 ? '' : 's'}</span>`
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
        <span class="bldg-counts">${deskCount} workstations${deskCount ? ` · ${onlineCount} online` : ''}${alertBadge}</span>
        <div class="mini-floor-row">
          ${sortedFloors.map(f => `<button class="mini-floor-btn ${isFocused && state.activeFloorId === f.id ? 'active' : ''}" data-fl="${esc(f.id)}" type="button">${esc(f.shortLabel)}</button>`).join('')}
          <button class="mini-floor-btn" data-gear="1" type="button" title="Building settings">⚙</button>
        </div>
      </div>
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
  const unassigned = state.ninjaDevices.filter(d => !used.has(normalizeHost(d.hostname)));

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
  document.getElementById('floorHudTitle').textContent = b.name;
  document.getElementById('floorHudAddr').textContent = b.address || b.department || '';

  const wrap = document.getElementById('floorButtons');
  wrap.innerHTML = '';
  const sorted = [...(b.floors || [])].sort((a, z) => z.level - a.level);
  for (const f of sorted) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'floor-pill' + (f.id === state.activeFloorId ? ' active' : '');
    const stCount = (f.stations || []).length;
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

  const b = getBuilding(state.focusedBuildingId) || state.campus.buildings?.[0];
  if (b) {
    const sorted = [...(b.floors || [])].sort((a, z) => a.level - z.level);
    fSel.innerHTML = sorted
      .map(f => `<option value="${esc(f.id)}" ${f.id === state.activeFloorId ? 'selected' : ''}>${esc(f.shortLabel)} — ${esc(f.name)} (${(f.stations || []).length})</option>`)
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
    resolveStation,
    moveStation,
    onMutate: () => {
      scheduleSave();
      renderAll();
    },
    clearSelection: () => setSelection(null),
    openEditorFor,
    addFloor: (bId) => addFloorToBuilding(bId),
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
    mapCtrl.render(state.campus, state.focusedBuildingId, state.activeFloorId, state.selection?.id || null);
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

  // Also search unassigned Ninja devices
  const used = getAssignedHostnameSet();
  for (const d of state.ninjaDevices) {
    if (used.has(normalizeHost(d.hostname))) continue;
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
