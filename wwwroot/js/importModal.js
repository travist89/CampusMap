// Import & Sync Modal Controller:
// - NinjaOne CSV drag-and-drop import (with Location auto-placement!)
// - Active Directory JSON / CSV import (works with Export-ADUsers.ps1)
// - Live NinjaOne REST API v2 config & sync
// - Full JSON backup / restore & layout clear utilities

export function initImportModal(callbacks) {
  const modal = document.getElementById('importModal');
  const openBtn = document.getElementById('btnOpenImport');
  const closeBtn = document.getElementById('btnCloseImportModal');

  const open = () => {
    modal.classList.remove('hidden');
    callbacks.onOpen?.();
  };
  const close = () => modal.classList.add('hidden');

  openBtn?.addEventListener('click', open);
  closeBtn?.addEventListener('click', close);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });

  modal.querySelectorAll('.modal-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      modal.querySelectorAll('.modal-tab').forEach(t => t.classList.remove('active'));
      modal.querySelectorAll('.modal-pane').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById('mtab-' + tab.dataset.mtab)?.classList.add('active');
    });
  });

  // 1. NinjaOne CSV Import
  setupDropzone(
    document.getElementById('ninjaCsvDropzone'),
    document.getElementById('ninjaCsvFile'),
    document.getElementById('btnBrowseNinjaCsv'),
    async (file) => {
      const mode = document.querySelector('input[name="ninjaMode"]:checked')?.value || 'merge';
      const autoPlace = document.getElementById('ninjaAutoPlace')?.checked !== false;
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
        statusEl.innerHTML = `<div class="status-ok">
          <strong>NinjaOne import complete!</strong> Added <strong>${data.importedCount}</strong>, updated <strong>${data.updatedCount}</strong> (Total: <strong>${data.totalCount}</strong> devices${data.autoPlacedCount ? `, auto-placed <strong>${data.autoPlacedCount}</strong> workstations onto matching buildings` : ''}).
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

  // 3. NinjaOne API v2 Config & Live Sync
  document.getElementById('btnSaveNinjaConfig')?.addEventListener('click', async () => {
    const statusEl = document.getElementById('ninjaApiStatus');
    const payload = {
      baseUrl: document.getElementById('ninjaApiBaseUrl').value.trim(),
      scope: document.getElementById('ninjaApiScope').value.trim(),
      clientId: document.getElementById('ninjaApiClientId').value.trim(),
      clientSecret: document.getElementById('ninjaApiClientSecret').value.trim() || null
    };
    try {
      const resp = await fetch('/api/ninja/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const saved = await resp.json();
      if (!resp.ok) throw new Error(saved.error || 'Failed to save config');
      document.getElementById('ninjaApiClientSecret').value = '';
      populateNinjaConfig(saved);
      statusEl.innerHTML = `<div class="status-ok">NinjaOne API settings saved locally on server.</div>`;
    } catch (err) {
      statusEl.innerHTML = `<div class="status-err">${escapeHtml(err.message)}</div>`;
    }
  });

  document.getElementById('btnSyncNinjaNow')?.addEventListener('click', async () => {
    const statusEl = document.getElementById('ninjaApiStatus');
    statusEl.innerHTML = 'Connecting to NinjaOne API v2...';
    try {
      const resp = await fetch('/api/ninja/sync?mode=merge&autoPlace=true', { method: 'POST' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Sync failed');
      statusEl.innerHTML = `<div class="status-ok">
        <strong>Live NinjaOne sync succeeded!</strong> Added ${data.importedCount}, updated ${data.updatedCount} (Total: ${data.totalCount} devices).
      </div>`;
      await callbacks.onDataChanged();
    } catch (err) {
      statusEl.innerHTML = `<div class="status-err">${escapeHtml(err.message)}</div>`;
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

  return { populateNinjaConfig, open, close };
}

export function populateNinjaConfig(cfg) {
  if (!cfg) return;
  document.getElementById('ninjaApiBaseUrl').value = cfg.baseUrl || 'https://app.ninjarmm.com';
  document.getElementById('ninjaApiScope').value = cfg.scope || 'monitoring';
  document.getElementById('ninjaApiClientId').value = cfg.clientId || '';
  const hint = document.getElementById('ninjaSecretHint');
  if (hint) {
    hint.textContent = cfg.hasClientSecret ? '(saved on server)' : '(not set)';
  }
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
