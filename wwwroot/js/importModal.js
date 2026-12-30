// Import & Sync Modal Controller:
// - NinjaOne CSV drag-and-drop import (with Location auto-placement!)
// - Active Directory JSON / CSV import (works with Export-ADUsers.ps1)
// - Live NinjaOne REST API v2 config, test connection, polling & sync
// - Full JSON backup / restore & layout clear utilities

const KNOWN_REGIONS = new Set([
  'https://app.ninjarmm.com',
  'https://us2.ninjarmm.com',
  'https://ca.ninjarmm.com',
  'https://eu.ninjarmm.com',
  'https://oc.ninjarmm.com',
  'https://jp.ninjarmm.com',
  'https://fed.ninjarmm.com'
]);

export function initImportModal(callbacks) {
  const modal = document.getElementById('importModal');
  const openBtn = document.getElementById('btnOpenImport');
  const closeBtn = document.getElementById('btnCloseImportModal');

  const activateTab = (tabId) => {
    modal.querySelectorAll('.modal-tab').forEach(t => {
      t.classList.toggle('active', 'mtab-' + t.dataset.mtab === tabId);
    });
    modal.querySelectorAll('.modal-pane').forEach(p => {
      p.classList.toggle('active', p.id === tabId);
    });
  };

  const open = () => {
    modal.classList.remove('hidden');
    callbacks.onOpen?.();
  };
  const openTab = (tabId) => {
    activateTab(tabId);
    open();
  };
  const close = () => modal.classList.add('hidden');

  openBtn?.addEventListener('click', open);
  closeBtn?.addEventListener('click', close);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });

  modal.querySelectorAll('.modal-tab').forEach(tab => {
    tab.addEventListener('click', () => activateTab('mtab-' + tab.dataset.mtab));
  });

  // Bidirectional Region Preset <-> Instance URL sync
  const regionSel = document.getElementById('ninjaApiRegion');
  const baseUrlInput = document.getElementById('ninjaApiBaseUrl');
  regionSel?.addEventListener('change', () => {
    if (regionSel.value !== 'custom' && baseUrlInput) {
      baseUrlInput.value = regionSel.value;
    }
  });
  baseUrlInput?.addEventListener('input', () => {
    if (!regionSel) return;
    const norm = baseUrlInput.value.trim().replace(/\/+$/, '');
    regionSel.value = KNOWN_REGIONS.has(norm) ? norm : 'custom';
  });

  const collectNinjaFormPayload = () => ({
    baseUrl: document.getElementById('ninjaApiBaseUrl').value.trim(),
    scope: document.getElementById('ninjaApiScope').value.trim() || 'monitoring',
    clientId: document.getElementById('ninjaApiClientId').value.trim(),
    clientSecret: document.getElementById('ninjaApiClientSecret').value.trim() || null,
    pollIntervalMinutes: Number(document.getElementById('ninjaPollInterval')?.value || 0),
    syncAlerts: document.getElementById('ninjaSyncAlerts')?.checked !== false,
    autoPlaceOnPoll: false
  });

  // 1. NinjaOne CSV Import
  setupDropzone(
    document.getElementById('ninjaCsvDropzone'),
    document.getElementById('ninjaCsvFile'),
    document.getElementById('btnBrowseNinjaCsv'),
    async (file) => {
      const mode = document.querySelector('input[name="ninjaMode"]:checked')?.value || 'merge';
      const autoPlace = document.getElementById('ninjaAutoPlace')?.checked === true;
      const statusEl = document.getElementById('ninjaCsvStatus');
      statusEl.innerHTML = 'Importing NinjaOne CSV...';
      try {
        const fd = new FormData();
        fd.append('file', file);
        const resp = await fetch(`/api/import/ninja-csv?mode=${encodeURIComponent(mode)}&autoPlace=${autoPlace}`, {
          method: 'POST',
          body: fd
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || 'Import failed');
        const removedParts = [];
        if (data.removedCount) removedParts.push(`removed <strong>${data.removedCount}</strong> deleted`);
        if (data.removedFromMapCount) removedParts.push(`removed <strong>${data.removedFromMapCount}</strong> from map`);
        if (data.relocatedCount) removedParts.push(`relocated <strong>${data.relocatedCount}</strong>`);
        const removedText = removedParts.length ? `, ${removedParts.join(', ')}` : '';
        statusEl.innerHTML = `<div class="status-ok">
          <strong>NinjaOne import complete!</strong> Added <strong>${data.importedCount}</strong>, updated <strong>${data.updatedCount}</strong>${removedText} (Total: <strong>${data.totalCount}</strong> devices${data.autoPlacedCount ? `, auto-placed <strong>${data.autoPlacedCount}</strong> workstations onto matching buildings` : ''}).
          ${data.warnings?.length ? '<br/><small>' + escapeHtml(data.warnings.join(' | ')) + '</small>' : ''}
        </div>`;
        await callbacks.onDataChanged();
      } catch (err) {
        statusEl.innerHTML = `<div class="status-err">${escapeHtml(err.message)}</div>`;
      }
    }
  );

  // 2. Active Directory JSON / CSV Import
  setupDropzone(
    document.getElementById('adDropzone'),
    document.getElementById('adFile'),
    document.getElementById('btnBrowseAd'),
    async (file) => {
      const mode = document.querySelector('input[name="adMode"]:checked')?.value || 'merge';
      const statusEl = document.getElementById('adImportStatus');
      statusEl.innerHTML = 'Importing Active Directory users...';
      try {
        const fd = new FormData();
        fd.append('file', file);
        const resp = await fetch(`/api/import/ad?mode=${encodeURIComponent(mode)}`, {
          method: 'POST',
          body: fd
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || 'AD import failed');
        statusEl.innerHTML = `<div class="status-ok">
          <strong>Active Directory import complete!</strong> Added <strong>${data.importedCount}</strong>, updated <strong>${data.updatedCount}</strong> (Total: <strong>${data.totalCount}</strong> users).
          ${data.warnings?.length ? '<br/><small>' + escapeHtml(data.warnings.join(' | ')) + '</small>' : ''}
        </div>`;
        await callbacks.onDataChanged();
      } catch (err) {
        statusEl.innerHTML = `<div class="status-err">${escapeHtml(err.message)}</div>`;
      }
    }
  );

  // 3. NinjaOne API v2 Test, Save & Sync
  document.getElementById('btnTestNinjaConfig')?.addEventListener('click', async () => {
    const statusEl = document.getElementById('ninjaApiStatus');
    const btn = document.getElementById('btnTestNinjaConfig');
    btn.disabled = true;
    statusEl.innerHTML = 'Testing NinjaOne API v2 connection...';
    try {
      const payload = collectNinjaFormPayload();
      const resp = await fetch('/api/ninja/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await readJsonSafe(resp);
      if (!resp.ok) throw new Error(data.error || `Connection test failed (HTTP ${resp.status})`);
      const orgText = data.organizations?.length ? escapeHtml(data.organizations.join(', ')) : `${data.organizationCount} org(s)`;
      const alertText = data.alertsAccessible
        ? `Alerts OK (${data.activeAlertCount} active)`
        : 'Alerts unavailable';
      statusEl.innerHTML = `<div class="status-ok">
        <strong>Connection successful!</strong> Org: <strong>${orgText}</strong> · Locations: <strong>${data.locationCount}</strong> · Devices sample: <strong>${data.sampleDeviceCount}</strong> · ${alertText}.
        ${data.warnings?.length ? '<br/><small>' + escapeHtml(data.warnings.join(' | ')) + '</small>' : ''}
      </div>`;
      renderDiscoveredLocations(data.locations || []);
    } catch (err) {
      statusEl.innerHTML = `<div class="status-err">${escapeHtml(err.message)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btnSaveNinjaConfig')?.addEventListener('click', async () => {
    const statusEl = document.getElementById('ninjaApiStatus');
    const payload = collectNinjaFormPayload();
    try {
      const resp = await fetch('/api/ninja/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const saved = await readJsonSafe(resp);
      if (!resp.ok) throw new Error(saved.error || `Failed to save config (HTTP ${resp.status})`);
      document.getElementById('ninjaApiClientSecret').value = '';
      populateNinjaConfig(saved);
      callbacks.onConfigSaved?.(saved);
      const pollNote = saved.pollIntervalMinutes > 0
        ? ` Auto-sync enabled every ${saved.pollIntervalMinutes} min.`
        : ' Auto-sync is off (manual mode).';
      statusEl.innerHTML = `<div class="status-ok">NinjaOne API settings saved locally on server.${pollNote}</div>`;
    } catch (err) {
      statusEl.innerHTML = `<div class="status-err">${escapeHtml(err.message)}</div>`;
    }
  });

  document.getElementById('btnSyncNinjaNow')?.addEventListener('click', async () => {
    const statusEl = document.getElementById('ninjaApiStatus');
    const btn = document.getElementById('btnSyncNinjaNow');
    btn.disabled = true;
    statusEl.innerHTML = 'Syncing devices, locations & alerts from NinjaOne API v2...';
    try {
      const resp = await fetch('/api/ninja/sync', { method: 'POST' });
      const data = await readJsonSafe(resp);
      if (!resp.ok) throw new Error(data.error || `Sync failed (HTTP ${resp.status})`);
      const removedParts = [];
      if (data.removedCount) removedParts.push(`removed <strong>${data.removedCount}</strong> deleted`);
      if (data.removedFromMapCount) removedParts.push(`removed <strong>${data.removedFromMapCount}</strong> from map`);
      if (data.relocatedCount) removedParts.push(`relocated <strong>${data.relocatedCount}</strong>`);
      const removedText = removedParts.length ? `, ${removedParts.join(', ')}` : '';
      statusEl.innerHTML = `<div class="status-ok">
        <strong>Live NinjaOne sync succeeded!</strong> Added <strong>${data.importedCount}</strong>, updated <strong>${data.updatedCount}</strong>${removedText} (Total: <strong>${data.totalCount}</strong> devices, <strong>${data.activeAlertCount || 0}</strong> active alerts${data.autoPlacedCount ? `, auto-placed <strong>${data.autoPlacedCount}</strong>` : ''}).
        ${data.warnings?.length ? '<br/><small>' + escapeHtml(data.warnings.join(' | ')) + '</small>' : ''}
      </div>`;
      renderDiscoveredLocations(data.discoveredLocations || []);
      await callbacks.onDataChanged();
    } catch (err) {
      statusEl.innerHTML = `<div class="status-err">${escapeHtml(err.message)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });

  // 4. Backup / Restore / Clear
  document.getElementById('btnDownloadBackup')?.addEventListener('click', async () => {
    const resp = await fetch('/api/backup');
    const data = await resp.json();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `campus-map-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  document.getElementById('restoreFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const statusEl = document.getElementById('backupStatus');
    try {
      const text = await file.text();
      const resp = await fetch('/api/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: text
      });
      if (!resp.ok) throw new Error('Restore failed — check JSON format.');
      statusEl.innerHTML = `<div class="status-ok">Backup restored successfully.</div>`;
      await callbacks.onDataChanged();
    } catch (err) {
      statusEl.innerHTML = `<div class="status-err">${escapeHtml(err.message)}</div>`;
    }
    e.target.value = '';
  });

  document.getElementById('btnClearStations')?.addEventListener('click', async () => {
    if (!confirm('Remove all placed workstations from floor plans? (Buildings, walls, NinjaOne devices, and AD data remain intact.)')) return;
    const statusEl = document.getElementById('backupStatus');
    await fetch('/api/clear-stations', { method: 'POST' });
    statusEl.innerHTML = `<div class="status-ok">Cleared workstation placements. All NinjaOne devices are now in Unassigned.</div>`;
    await callbacks.onDataChanged();
  });

  document.getElementById('btnResetCampus')?.addEventListener('click', async () => {
    if (!confirm('Reset building outlines and floors to empty shells?')) return;
    const statusEl = document.getElementById('backupStatus');
    await fetch('/api/reset-campus', { method: 'POST' });
    statusEl.innerHTML = `<div class="status-ok">Reset building shells.</div>`;
    await callbacks.onDataChanged();
  });

  return { populateNinjaConfig, open, openTab, close };
}

export function populateNinjaConfig(cfg) {
  if (!cfg) return;
  const baseUrl = (cfg.baseUrl || 'https://app.ninjarmm.com').replace(/\/+$/, '');
  const baseUrlEl = document.getElementById('ninjaApiBaseUrl');
  const regionEl = document.getElementById('ninjaApiRegion');
  if (baseUrlEl) baseUrlEl.value = baseUrl;
  if (regionEl) regionEl.value = KNOWN_REGIONS.has(baseUrl) ? baseUrl : 'custom';

  const scopeEl = document.getElementById('ninjaApiScope');
  if (scopeEl) scopeEl.value = cfg.scope || 'monitoring';

  const idEl = document.getElementById('ninjaApiClientId');
  if (idEl) idEl.value = cfg.clientId || '';

  const pollEl = document.getElementById('ninjaPollInterval');
  if (pollEl) pollEl.value = String(cfg.pollIntervalMinutes || 0);

  const alertsEl = document.getElementById('ninjaSyncAlerts');
  if (alertsEl) alertsEl.checked = cfg.syncAlerts !== false;

  const autoPlaceEl = document.getElementById('ninjaAutoPlaceOnPoll');
  if (autoPlaceEl) autoPlaceEl.checked = cfg.autoPlaceOnPoll !== false;

  const hint = document.getElementById('ninjaSecretHint');
  if (hint) {
    hint.textContent = cfg.hasClientSecret ? '(saved on server)' : '(not set)';
  }

  const metaEl = document.getElementById('ninjaLastSyncMeta');
  if (metaEl) {
    if (cfg.lastSyncError) {
      metaEl.innerHTML = `<span style="color:#b91c1c;">Last sync error: ${escapeHtml(cfg.lastSyncError)}</span>`;
    } else if (cfg.lastSyncedUtc) {
      const dt = new Date(cfg.lastSyncedUtc);
      metaEl.textContent = `Last synced: ${dt.toLocaleString()} · ${cfg.lastDeviceCount || 0} devices · ${cfg.lastAlertCount || 0} active alerts`;
    } else {
      metaEl.textContent = 'Not synced via API yet.';
    }
  }

  renderDiscoveredLocations(cfg.discoveredLocations || []);
}

function renderDiscoveredLocations(locations) {
  const wrap = document.getElementById('ninjaDiscoveredLocations');
  if (!wrap) return;
  if (!locations || !locations.length) {
    wrap.innerHTML = '';
    return;
  }
  wrap.innerHTML = `
    <div style="margin-top:6px;">
      <div class="muted" style="font-size:11.5px;font-weight:600;">Discovered NinjaOne Locations (enter these in Building Settings → <em>NinjaOne Location Match</em>):</div>
      <div class="loc-chip-wrap">
        ${locations.map(l => `<span class="loc-chip">${escapeHtml(l)}</span>`).join('')}
      </div>
    </div>
  `;
}

function setupDropzone(zone, fileInput, browseBtn, onFile) {
  if (!zone || !fileInput) return;
  browseBtn?.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.[0]) {
      onFile(fileInput.files[0]);
      fileInput.value = '';
    }
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('drag-over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    const file = e.dataTransfer.files?.[0];
    if (file) onFile(file);
  });
}

function escapeHtml(str) {
  return String(str ?? '')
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
