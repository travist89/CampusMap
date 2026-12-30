// Right-Hand Inspector Drawer for Workstations (NinjaOne + Active Directory + Accessories),
// Rooms/Zones, Walls, and Building Properties.

const ROOM_SWATCHES = [
  '#dbeafe', '#e0f2fe', '#dcfce7', '#ccfbf1', '#fef3c7',
  '#ffedd5', '#fee2e2', '#ede9fe', '#f1f5f9', '#fce7f3'
];

const ACCESSORY_TYPES = [
  'Monitor', 'Dock', 'Phone', 'Printer', 'Scanner', 'UPS', 'Webcam', 'Headset', 'BadgeReader', 'Other'
];

export function renderInspector(container, titleEl, state, ctx, actions) {
  const { selection } = ctx;
  if (!selection) {
    container.innerHTML = '';
    return;
  }

  const building = actions.getBuilding
    ? actions.getBuilding(selection.buildingId)
    : (state.campus.buildings || []).find(b => b.id === selection.buildingId);
  if (!building) return;

  if (selection.type === 'building') {
    if (building.isVirtualAnnex || building.isVirtualStaleAnnex) {
      const parentB = (state.campus.buildings || []).find(b => b.id === building.parentBuildingId);
      if (parentB) renderBuildingInspector(container, titleEl, parentB, state, actions);
      return;
    }
    renderBuildingInspector(container, titleEl, building, state, actions);
    return;
  }

  const floor = (building.floors || []).find(f => f.id === selection.floorId);
  if (!floor) return;

  if (selection.type === 'station') {
    const station = (floor.stations || []).find(s => s.id === selection.id);
    if (!station) return;

    if (building.isVirtualUnplacedAnnex && station._unplacedRef) {
      renderUnplacedSiteDeviceInspector(container, titleEl, building, station, state, actions);
      return;
    }

    if (building.isVirtualStaleAnnex && station._staleRef) {
      if (station._staleRef.kind === 'placed') {
        const realB = (state.campus.buildings || []).find(b => b.id === station._staleRef.realBuildingId);
        const realF = realB ? (realB.floors || []).find(f => f.id === station._staleRef.realFloorId) : null;
        const realSt = realF ? (realF.stations || []).find(s => s.id === station._staleRef.stationId) : null;
        if (realB && realF && realSt) {
          const bannerHtml = `
            <div class="insp-stale-banner">
              <strong>Stale (&gt;30d Offline) Annex</strong><br/>
              Grouped here temporarily because NinjaOne reports it offline for more than 30 days.
              Its saved desk on <strong>${esc(realB.name)} · ${esc(realF.shortLabel || 'F' + realF.level)}</strong> is preserved and it will return automatically once back online.
            </div>`;
          renderStationInspector(container, titleEl, realB, realF, realSt, state, actions, bannerHtml);
          return;
        }
      } else if (station._staleRef.kind === 'unplaced') {
        renderUnplacedStaleInspector(container, titleEl, building, station, state, actions);
        return;
      }
    }

    renderStationInspector(container, titleEl, building, floor, station, state, actions, '');
  } else if (selection.type === 'room') {
    const rm = (floor.rooms || []).find(r => r.id === selection.id);
    if (rm) renderRoomInspector(container, titleEl, building, floor, rm, actions);
  } else if (selection.type === 'wall') {
    const wl = (floor.walls || []).find(w => w.id === selection.id);
    if (wl) renderWallInspector(container, titleEl, building, floor, wl, actions);
  }
}

function renderPublicIpCallout(resolved, actions) {
  if (!resolved?.isExternalPublicIp || !resolved.publicIp) return '';
  const entries = actions.getKnownPublicIpEntries ? actions.getKnownPublicIpEntries() : [];
  const knownSummary = entries.length
    ? entries.map(e => `<code>${esc(e.ip)}</code>${e.owners?.length ? ` (${esc(e.owners.join(', '))})` : ''}`).join(', ')
    : 'none configured';
  return `
    <div class="insp-ext-ip-banner">
      <strong>External Public IP Detected</strong><br/>
      <code>${esc(resolved.publicIp)}</code> does not match any known organization WAN IP (${knownSummary}).
      <div class="insp-ext-ip-actions">
        <button class="btn btn-secondary btn-xs" type="button" data-trust-ip="${esc(resolved.publicIp)}">+ Trust this IP</button>
      </div>
    </div>`;
}

function renderPublicIpKvRow(ninja, resolved) {
  if (!ninja?.publicIp) return '';
  const tag = resolved?.isExternalPublicIp
    ? '<span class="pill pill-ext-ip">External</span>'
    : (resolved?.publicIpOwner ? `<span class="pill pill-ip-site">${esc(resolved.publicIpOwner)}</span>` : '');
  return `<div class="kv-key">Public IP</div><div class="kv-val mono" style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;"><span>${esc(ninja.publicIp)}</span>${tag}<button class="btn btn-ghost btn-xs" data-copy-pubip="${esc(ninja.publicIp)}" type="button" style="padding:1px 5px;">Copy</button></div>`;
}

function bindPublicIpActions(container, actions) {
  container.querySelectorAll('[data-trust-ip]').forEach(btn => {
    btn.addEventListener('click', () => {
      const ip = btn.dataset.trustIp;
      if (ip) actions.trustPublicIp?.(ip);
    });
  });
  container.querySelectorAll('[data-copy-pubip]').forEach(btn => {
    btn.addEventListener('click', () => {
      const ip = btn.dataset.copyPubip;
      if (ip) {
        navigator.clipboard?.writeText(ip);
        actions.toast?.(`Copied Public IP ${ip}`);
      }
    });
  });
}

function renderUnplacedSiteDeviceInspector(container, titleEl, annexBldg, vst, state, actions) {
  const resolved = actions.resolveStation(vst);
  const ninja = resolved.ninjaDevice;
  const ad = resolved.adUser;
  const parentB = (state.campus.buildings || []).find(b => b.id === vst._unplacedRef?.parentBuildingId);
  const sortedFloors = parentB ? [...(parentB.floors || [])].sort((a, z) => a.level - z.level) : [];
  const roleBadge = ninja?.deviceType || 'Workstation';
  const statusPill =
    resolved.status === 'Online' ? '<span class="pill pill-online">● Online</span>' :
    resolved.status === 'Offline' ? '<span class="pill pill-offline">● Offline</span>' :
    '<span class="pill pill-neutral">Unknown</span>';
  const alerts = resolved.alerts || [];
  const extIpPill = resolved.isExternalPublicIp ? '<span class="pill pill-ext-ip">External IP</span>' : '';
  const rebootPill = resolved.needsReboot ? '<span class="pill pill-stale">Needs Reboot</span>' : '';
  const maintPill = resolved.maintenanceStatus ? `<span class="pill pill-maint">${esc(resolved.maintenanceStatus.replace(/_/g, ' '))}</span>` : '';
  const alertPill = alerts.length ? `<span class="pill pill-alert">${alerts.length} Alert${alerts.length === 1 ? '' : 's'}</span>` : '';

  titleEl.innerHTML = `<span>${esc(roleBadge)}</span> <span class="pill pill-live">Unplaced</span>`;

  const initials = getInitials(resolved.displayName || vst.hostname || vst.label);
  const osText = [
    (ninja?.osName || '').replace(/^Microsoft\s+/i, '').replace(/\s+Edition$/i, ''),
    ninja?.osReleaseId
  ].filter(Boolean).join(' ');
  const diskPct = ninja?.diskUsagePct;
  const diskClass = diskPct >= 92 ? 'crit' : diskPct >= 80 ? 'warn' : '';
  const diskHtml = ninja?.diskSummary ? `
    <div class="disk-bar-wrap">
      <div class="card-row"><span class="kv-key">Storage</span><span class="kv-val">${esc(ninja.diskSummary)}</span></div>
      ${diskPct != null ? `<div class="disk-bar-track"><div class="disk-bar-fill ${diskClass}" style="width:${Math.min(100, diskPct)}%"></div></div>` : ''}
    </div>` : '';
  const baseUrl = (state.ninjaConfig?.baseUrl || '').replace(/\/+$/, '');
  const ninjaLink = (ninja?.ninjaDeviceId && baseUrl)
    ? `${baseUrl}/#/deviceDashboard/${encodeURIComponent(ninja.ninjaDeviceId)}/overview`
    : '';
  const alertsHtml = alerts.length ? `
    <div class="insp-alert-box">
      <div class="insp-alert-head">Active NinjaOne Alerts (${alerts.length})</div>
      ${alerts.map(a => `
        <div class="alert-item">
          <div class="alert-item-title">
            ${a.severity ? `<span class="alert-sev">${esc(a.severity)}</span>` : ''}
            <span>${esc(a.conditionName || a.subject || a.sourceType || 'Alert')}</span>
          </div>
          ${a.message ? `<div class="alert-item-msg">${esc(a.message)}</div>` : ''}
        </div>
      `).join('')}
    </div>` : '';

  const extIpBanner = renderPublicIpCallout(resolved, actions);
  container.innerHTML = `
    <div class="insp-unplaced-banner">
      <strong>Unplaced PC — ${esc(parentB?.name || annexBldg.parentBuildingName || 'Site')}</strong><br/>
      Assigned to <strong>${esc(ninja?.locationTag || parentB?.ninjaLocation || 'this site')}</strong> in NinjaOne, but not placed on a floor plan yet.
      Choose a floor below to place it inside the building.
    </div>
    ${extIpBanner}

    <div class="insp-card hero">
      <div class="insp-section-title">
        <span>Assigned Person</span>
        ${resolved.sourceLabel ? `<span class="pill pill-live">${esc(resolved.sourceLabel)}</span>` : ''}
      </div>
      <div class="user-hero">
        <div class="avatar">${esc(initials)}</div>
        <div>
          <div class="user-name">${esc(resolved.displayName || vst.hostname)}</div>
          <div class="user-role">${esc([resolved.title, resolved.department].filter(Boolean).join(' · ') || (ninja?.lastLoggedInUser ? 'Last Login: ' + ninja.lastLoggedInUser : 'No AD profile matched'))}</div>
        </div>
      </div>
      <div class="user-contact">
        ${ad?.email ? `<a href="mailto:${esc(ad.email)}">${esc(ad.email)}</a>` : ''}
        ${resolved.phone ? `<span>📞 ${esc(resolved.phone)}${resolved.extension ? ' x' + esc(resolved.extension) : ''}</span>` : (resolved.extension ? `<span>📞 Ext. ${esc(resolved.extension)}</span>` : '')}
      </div>
    </div>

    ${parentB && sortedFloors.length ? `
    <div class="insp-card">
      <div class="insp-section-title"><span>Place on Floor Plan</span></div>
      <div class="field-stack">
        <label>Target Floor
          <select id="inspPlaceFloorSelect">
            ${sortedFloors.map(f => `<option value="${esc(f.id)}">${esc(f.shortLabel)} — ${esc(f.name)}</option>`).join('')}
          </select>
        </label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="btnPlaceAndEditSite" class="btn btn-primary btn-sm" type="button" style="flex:1;">Place &amp; Drag in Editor</button>
          <button id="btnPlaceOnFloorSite" class="btn btn-secondary btn-sm" type="button">Place on Floor</button>
        </div>
      </div>
    </div>` : ''}

    <div class="insp-card">
      <div class="insp-section-title">
        <span>NinjaOne Workstation Data</span>
        <span class="insp-status-row">${statusPill}${extIpPill}${alertPill}${rebootPill}${maintPill}</span>
      </div>
      ${alertsHtml}
      <div class="kv-grid" style="${alertsHtml ? 'margin-top:10px;padding-top:8px;border-top:1px solid var(--border);' : ''}">
        <div class="kv-key">Hostname</div><div class="kv-val mono">${esc(vst.hostname || '—')}</div>
        <div class="kv-key">Display Name</div><div class="kv-val">${esc(ninja?.displayName || '—')}</div>
        <div class="kv-key">Last Login</div><div class="kv-val mono">${esc(ninja?.lastLoggedInUser || '—')}</div>
        <div class="kv-key">Ninja Location</div><div class="kv-val">${esc(ninja?.locationTag || '—')}</div>
        <div class="kv-key">Make / Model</div><div class="kv-val">${esc([ninja?.manufacturer, ninja?.model].filter(Boolean).join(' ') || '—')}</div>
        <div class="kv-key">Serial / Tag</div><div class="kv-val mono">${esc(ninja?.serialNumber || '—')}</div>
        <div class="kv-key">IPv4 Address</div><div class="kv-val mono">${esc(ninja?.ipAddress || '—')}</div>
        ${renderPublicIpKvRow(ninja, resolved)}
        ${ninja?.macAddress ? `<div class="kv-key">MAC</div><div class="kv-val mono">${esc(ninja.macAddress)}</div>` : ''}
        <div class="kv-key">OS</div><div class="kv-val">${esc(osText || '—')}</div>
        <div class="kv-key">CPU / RAM</div><div class="kv-val">${esc([ninja?.cpu, ninja?.ramGb].filter(Boolean).join(' · ') || '—')}</div>
        <div class="kv-key">Last Online</div><div class="kv-val">${esc(ninja?.lastContact || '—')}</div>
      </div>
      ${diskHtml}
      ${ninjaLink ? `<div style="margin-top:10px;"><a class="btn btn-secondary btn-sm" href="${esc(ninjaLink)}" target="_blank" rel="noopener noreferrer">Open in NinjaOne ↗</a></div>` : ''}
    </div>
  `;

  bindPublicIpActions(container, actions);
  container.querySelector('#btnPlaceAndEditSite')?.addEventListener('click', () => {
    const floorId = container.querySelector('#inspPlaceFloorSelect')?.value || sortedFloors[0]?.id;
    actions.placeUnplacedSiteDevice?.(parentB.id, floorId, vst._unplacedRef.hostname, { openEditor: true });
  });
  container.querySelector('#btnPlaceOnFloorSite')?.addEventListener('click', () => {
    const floorId = container.querySelector('#inspPlaceFloorSelect')?.value || sortedFloors[0]?.id;
    actions.placeUnplacedSiteDevice?.(parentB.id, floorId, vst._unplacedRef.hostname, { openEditor: false });
  });
}

function renderUnplacedStaleInspector(container, titleEl, annexBldg, vst, state, actions) {
  const resolved = actions.resolveStation(vst);
  const ninja = resolved.ninjaDevice;
  const ad = resolved.adUser;
  const parentB = (state.campus.buildings || []).find(b => b.id === vst._staleRef?.parentBuildingId);
  const roleBadge = ninja?.deviceType || 'Workstation';
  titleEl.innerHTML = `<span>${esc(roleBadge)}</span> <span class="pill pill-stale">Stale (&gt;30d)</span>`;

  const initials = getInitials(resolved.displayName || vst.hostname || vst.label);
  const osText = [
    (ninja?.osName || '').replace(/^Microsoft\s+/i, '').replace(/\s+Edition$/i, ''),
    ninja?.osReleaseId
  ].filter(Boolean).join(' ');
  const diskPct = ninja?.diskUsagePct;
  const diskClass = diskPct >= 92 ? 'crit' : diskPct >= 80 ? 'warn' : '';
  const diskHtml = ninja?.diskSummary ? `
    <div class="disk-bar-wrap">
      <div class="card-row"><span class="kv-key">Storage</span><span class="kv-val">${esc(ninja.diskSummary)}</span></div>
      ${diskPct != null ? `<div class="disk-bar-track"><div class="disk-bar-fill ${diskClass}" style="width:${Math.min(100, diskPct)}%"></div></div>` : ''}
    </div>` : '';
  const baseUrl = (state.ninjaConfig?.baseUrl || '').replace(/\/+$/, '');
  const ninjaLink = (ninja?.ninjaDeviceId && baseUrl)
    ? `${baseUrl}/#/deviceDashboard/${encodeURIComponent(ninja.ninjaDeviceId)}/overview`
    : '';

  const extIpPill = resolved.isExternalPublicIp ? '<span class="pill pill-ext-ip">External IP</span>' : '';
  const extIpBanner = renderPublicIpCallout(resolved, actions);
  container.innerHTML = `
    <div class="insp-stale-banner">
      <strong>Unplaced Stale (&gt;30d Offline) Device</strong><br/>
      Matched to <strong>${esc(parentB?.name || annexBldg.parentBuildingName || 'this site')}</strong> via NinjaOne location tag.
      It is held in this virtual annex so it doesn't clutter the real floor plan until it comes back online.
    </div>
    ${extIpBanner}

    <div class="insp-card hero">
      <div class="insp-section-title">
        <span>Last Known Person</span>
        ${resolved.sourceLabel ? `<span class="pill pill-live">${esc(resolved.sourceLabel)}</span>` : ''}
      </div>
      <div class="user-hero">
        <div class="avatar">${esc(initials)}</div>
        <div>
          <div class="user-name">${esc(resolved.displayName || vst.hostname)}</div>
          <div class="user-role">${esc([resolved.title, resolved.department].filter(Boolean).join(' · ') || (ninja?.lastLoggedInUser ? 'Last Login: ' + ninja.lastLoggedInUser : 'No AD profile matched'))}</div>
        </div>
      </div>
      <div class="user-contact">
        ${ad?.email ? `<a href="mailto:${esc(ad.email)}">${esc(ad.email)}</a>` : ''}
        ${resolved.phone ? `<span>📞 ${esc(resolved.phone)}${resolved.extension ? ' x' + esc(resolved.extension) : ''}</span>` : (resolved.extension ? `<span>📞 Ext. ${esc(resolved.extension)}</span>` : '')}
      </div>
    </div>

    <div class="insp-card">
      <div class="insp-section-title">
        <span>NinjaOne Workstation Data</span>
        <span class="insp-status-row"><span class="pill pill-stale">● Stale (&gt;30d)</span>${extIpPill}</span>
      </div>
      <div class="kv-grid">
        <div class="kv-key">Hostname</div><div class="kv-val mono">${esc(vst.hostname || '—')}</div>
        <div class="kv-key">Display Name</div><div class="kv-val">${esc(ninja?.displayName || '—')}</div>
        <div class="kv-key">Last Login</div><div class="kv-val mono">${esc(ninja?.lastLoggedInUser || '—')}</div>
        <div class="kv-key">Ninja Location</div><div class="kv-val">${esc(ninja?.locationTag || '—')}</div>
        <div class="kv-key">Make / Model</div><div class="kv-val">${esc([ninja?.manufacturer, ninja?.model].filter(Boolean).join(' ') || '—')}</div>
        <div class="kv-key">Serial / Tag</div><div class="kv-val mono">${esc(ninja?.serialNumber || '—')}</div>
        <div class="kv-key">IPv4 Address</div><div class="kv-val mono">${esc(ninja?.ipAddress || '—')}</div>
        ${renderPublicIpKvRow(ninja, resolved)}
        ${ninja?.macAddress ? `<div class="kv-key">MAC</div><div class="kv-val mono">${esc(ninja.macAddress)}</div>` : ''}
        <div class="kv-key">OS</div><div class="kv-val">${esc(osText || '—')}</div>
        <div class="kv-key">CPU / RAM</div><div class="kv-val">${esc([ninja?.cpu, ninja?.ramGb].filter(Boolean).join(' · ') || '—')}</div>
        <div class="kv-key">Last Online</div><div class="kv-val">${esc(ninja?.lastContact || '—')}</div>
      </div>
      ${diskHtml}
      ${ninjaLink ? `<div style="margin-top:10px;"><a class="btn btn-secondary btn-sm" href="${esc(ninjaLink)}" target="_blank" rel="noopener noreferrer">Open in NinjaOne ↗</a></div>` : ''}
    </div>

    ${parentB ? `
      <div style="display:flex;justify-content:flex-end;">
        <button id="btnPlaceUnplacedStale" class="btn btn-secondary btn-sm" type="button">Place in Real Building Anyway</button>
      </div>` : ''}
  `;

  bindPublicIpActions(container, actions);
  container.querySelector('#btnPlaceUnplacedStale')?.addEventListener('click', () => {
    actions.placeUnplacedStaleDevice?.(parentB.id, vst._staleRef.hostname);
  });
}

function renderStationInspector(container, titleEl, building, floor, st, state, actions, bannerHtml = '') {
  const resolved = actions.resolveStation(st);
  const allNinja = state.ninjaDevices || [];
  const ninja = resolved.ninjaDevice;
  const ad = resolved.adUser;

  const roleBadge = ninja?.deviceType || (st.kind === 'laptop' ? 'Laptop' : st.kind === 'workstation' ? 'Workstation' : st.kind);
  titleEl.innerHTML = `<span>${esc(roleBadge)}</span> <span class="pill pill-neutral">${esc(building.code)} · ${esc(floor.shortLabel || 'F' + floor.level)}</span>`;

  const initials = getInitials(resolved.displayName || st.hostname || st.label);
  const statusPill =
    resolved.status === 'Online' ? '<span class="pill pill-online">● Online</span>' :
    resolved.status === 'Offline' ? '<span class="pill pill-offline">● Offline</span>' :
    resolved.status === 'Stale' ? '<span class="pill pill-stale">● Stale (&gt;30d)</span>' :
    '<span class="pill pill-neutral">Not Linked</span>';

  const sourcePill = resolved.sourceLabel
    ? `<span class="pill pill-live">${esc(resolved.sourceLabel)}</span>`
    : '';

  const diskPct = ninja?.diskUsagePct;
  const diskClass = diskPct >= 92 ? 'crit' : diskPct >= 80 ? 'warn' : '';
  const diskHtml = ninja?.diskSummary ? `
    <div class="disk-bar-wrap">
      <div class="card-row"><span class="kv-key">Storage</span><span class="kv-val">${esc(ninja.diskSummary)}</span></div>
      ${diskPct != null ? `<div class="disk-bar-track"><div class="disk-bar-fill ${diskClass}" style="width:${Math.min(100, diskPct)}%"></div></div>` : ''}
    </div>` : '';

  const osText = [
    (ninja?.osName || '').replace(/^Microsoft\s+/i, '').replace(/\s+Edition$/i, ''),
    ninja?.osReleaseId
  ].filter(Boolean).join(' ');

  const accessoriesHtml = (st.accessories || []).map((acc, idx) => `
    <div class="acc-item">
      <div>
        <div class="acc-title">${esc(acc.type)}${acc.label ? ' — ' + esc(acc.label) : ''}</div>
        <div class="acc-sub">${[acc.model, acc.serial ? 'S/N: ' + acc.serial : '', acc.assetTag ? 'Tag: ' + acc.assetTag : ''].filter(Boolean).map(esc).join(' · ') || 'No model details'}</div>
      </div>
      <button class="icon-btn" data-del-acc="${idx}" title="Remove accessory">✕</button>
    </div>
  `).join('') || '<div class="muted">No desk accessories recorded yet.</div>';

  // All building/floor options for one-click move
  const floorTargets = [];
  for (const b of state.campus.buildings || []) {
    for (const f of [...(b.floors || [])].sort((a, z) => a.level - z.level)) {
      floorTargets.push({ bId: b.id, fId: f.id, label: `${b.name} — ${f.shortLabel} (${f.name})` });
    }
  }
  const currentTargetVal = `${building.id}|${floor.id}`;

  const alerts = resolved.alerts || [];
  const extIpPill = resolved.isExternalPublicIp ? '<span class="pill pill-ext-ip">External IP</span>' : '';
  const extIpBanner = renderPublicIpCallout(resolved, actions);
  const rebootPill = resolved.needsReboot ? '<span class="pill pill-stale">Needs Reboot</span>' : '';
  const maintPill = resolved.maintenanceStatus ? `<span class="pill pill-maint">${esc(resolved.maintenanceStatus.replace(/_/g, ' '))}</span>` : '';
  const alertPill = alerts.length ? `<span class="pill pill-alert">${alerts.length} Alert${alerts.length === 1 ? '' : 's'}</span>` : '';

  const baseUrl = (state.ninjaConfig?.baseUrl || '').replace(/\/+$/, '');
  const ninjaLink = (ninja?.ninjaDeviceId && baseUrl)
    ? `${baseUrl}/#/deviceDashboard/${encodeURIComponent(ninja.ninjaDeviceId)}/overview`
    : '';

  const alertsHtml = alerts.length ? `
    <div class="insp-alert-box">
      <div class="insp-alert-head">Active NinjaOne Alerts (${alerts.length})</div>
      ${alerts.map(a => `
        <div class="alert-item">
          <div class="alert-item-title">
            ${a.severity ? `<span class="alert-sev">${esc(a.severity)}</span>` : ''}
            <span>${esc(a.conditionName || a.subject || a.sourceType || 'Alert')}</span>
          </div>
          ${a.message ? `<div class="alert-item-msg">${esc(a.message)}</div>` : ''}
        </div>
      `).join('')}
    </div>` : '';

  container.innerHTML = `${bannerHtml}${extIpBanner}
    <div class="insp-card hero">
      <div class="insp-section-title">
        <span>Assigned Person</span>
        <span>${sourcePill}</span>
      </div>
      <div class="user-hero">
        <div class="avatar">${esc(initials)}</div>
        <div>
          <div class="user-name">${esc(resolved.displayName || 'Unassigned Seat')}</div>
          <div class="user-role">${esc([resolved.title, resolved.department].filter(Boolean).join(' · ') || (ninja?.lastLoggedInUser ? 'Last Login: ' + ninja.lastLoggedInUser : 'Link a NinjaOne hostname below'))}</div>
        </div>
      </div>
      <div class="user-contact">
        ${ad?.email ? `<a href="mailto:${esc(ad.email)}">${esc(ad.email)}</a>` : ''}
        ${resolved.phone ? `<span>📞 ${esc(resolved.phone)}${resolved.extension ? ' x' + esc(resolved.extension) : ''}</span>` : (resolved.extension ? `<span>📞 Ext. ${esc(resolved.extension)}</span>` : '')}
        ${ad?.manager ? `<span class="muted">Mgr: ${esc(ad.manager)}</span>` : ''}
        ${!ad && ninja?.lastLoggedInUser ? `<span class="muted">Import AD to pull title, dept, phone &amp; email</span>` : ''}
      </div>
    </div>

    <div class="insp-card">
      <div class="insp-section-title">
        <span>NinjaOne Workstation Data</span>
        <span class="insp-status-row">${statusPill}${extIpPill}${alertPill}${rebootPill}${maintPill}</span>
      </div>
      <div class="field-stack">
        <div class="field-row-2">
          <label>Label
            <input id="inspStLabel" type="text" value="${esc(st.label)}" />
          </label>
          <label>Type
            <select id="inspStKind">
              ${['workstation', 'laptop', 'mobile', 'printer', 'kiosk', 'av'].map(k => `<option value="${k}" ${st.kind === k ? 'selected' : ''}>${k}</option>`).join('')}
            </select>
          </label>
        </div>
        <label>Linked Hostname (NinjaOne System Name)
          <input id="inspStHost" type="text" list="ninjaHostnameList" value="${esc(st.hostname)}" placeholder="e.g. WS-101" />
          <datalist id="ninjaHostnameList">
            ${allNinja.map(d => `<option value="${esc(d.hostname)}">${esc(d.displayName)} · ${esc(d.lastLoggedInUser || d.locationTag || '')}</option>`).join('')}
          </datalist>
        </label>
      </div>

      ${alertsHtml}

      ${ninja ? `
        <div class="kv-grid" style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);">
          <div class="kv-key">Display Name</div><div class="kv-val">${esc(ninja.displayName || '—')}</div>
          <div class="kv-key">Last Login</div><div class="kv-val mono">${esc(ninja.lastLoggedInUser || '—')}</div>
          <div class="kv-key">Ninja Location</div><div class="kv-val">${esc(ninja.locationTag || '—')}${ninja.domain ? ' · ' + esc(ninja.domain) : ''}</div>
          <div class="kv-key">Make / Model</div><div class="kv-val">${esc([ninja.manufacturer, ninja.model].filter(Boolean).join(' ') || '—')}</div>
          <div class="kv-key">Serial / Tag</div><div class="kv-val mono">${esc(ninja.serialNumber || '—')}</div>
          <div class="kv-key">IPv4 Address</div><div class="kv-val mono">${esc(ninja.ipAddress || '—')} ${ninja.ipAddress ? `<button class="btn btn-ghost btn-xs" id="btnCopyIp" type="button" style="padding:1px 5px;margin-left:4px;">Copy</button>` : ''}</div>
          ${renderPublicIpKvRow(ninja, resolved)}
          ${ninja.macAddress ? `<div class="kv-key">MAC</div><div class="kv-val mono">${esc(ninja.macAddress)}</div>` : ''}
          <div class="kv-key">OS</div><div class="kv-val">${esc(osText || '—')}</div>
          <div class="kv-key">CPU / RAM</div><div class="kv-val">${esc([ninja.cpu, ninja.ramGb].filter(Boolean).join(' · ') || '—')}</div>
          ${ninja.wifiSsid ? `<div class="kv-key">Wi-Fi SSID</div><div class="kv-val">${esc(ninja.wifiSsid)}</div>` : ''}
          <div class="kv-key">Last Online</div><div class="kv-val">${esc(ninja.lastContact || '—')}</div>
          ${ninja.lastBootTime ? `<div class="kv-key">Last Boot</div><div class="kv-val">${esc(ninja.lastBootTime)}</div>` : ''}
        </div>
        ${diskHtml}
        ${ninjaLink ? `<div style="margin-top:10px;"><a class="btn btn-secondary btn-sm" href="${esc(ninjaLink)}" target="_blank" rel="noopener noreferrer">Open in NinjaOne ↗</a></div>` : ''}
      ` : (st.hostname ? `<div class="muted" style="margin-top:8px;">Hostname <code>${esc(st.hostname)}</code> not found in imported NinjaOne devices yet.</div>` : '')}
    </div>

    <div class="insp-card">
      <div class="insp-section-title"><span>Placement &amp; Notes</span></div>
      <div class="field-stack">
        <label>Building &amp; Floor (quick move)
          <select id="inspStMoveFloor">
            ${floorTargets.map(t => `<option value="${esc(t.bId + '|' + t.fId)}" ${currentTargetVal === (t.bId + '|' + t.fId) ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}
          </select>
        </label>
        <div class="field-row-2">
          <label>Asset Tag
            <input id="inspStAsset" type="text" value="${esc(st.assetTag)}" placeholder="Optional" />
          </label>
          <label>Wall Jack / Port
            <input id="inspStJack" type="text" value="${esc(st.portJack)}" placeholder="Optional" />
          </label>
        </div>
        <label>Notes
          <textarea id="inspStNotes" placeholder="Desk notes, dock details, special software, etc.">${esc(st.notes)}</textarea>
        </label>
      </div>
    </div>

    <div class="insp-card">
      <div class="insp-section-title"><span>Accessories &amp; Peripherals (${(st.accessories || []).length})</span></div>
      <div id="accList">${accessoriesHtml}</div>
      <div class="field-stack" style="margin-top:9px;padding-top:9px;border-top:1px solid var(--border);">
        <div class="field-row-2">
          <select id="newAccType">${ACCESSORY_TYPES.map(t => `<option value="${t}">${t}</option>`).join('')}</select>
          <input id="newAccLabel" type="text" placeholder="Label (e.g. Dual 24&quot;)" />
        </div>
        <div class="field-row-2">
          <input id="newAccModel" type="text" placeholder="Model (e.g. Dell WD19S)" />
          <input id="newAccSerial" type="text" placeholder="Serial / Tag (opt)" />
        </div>
        <button id="btnAddAccessory" class="btn btn-secondary btn-sm" type="button">+ Add Accessory</button>
      </div>
    </div>

    <div class="insp-card">
      <div class="insp-section-title"><span>Manual User Override</span></div>
      <div class="field-stack">
        <label class="check-inline" style="flex-direction:row;">
          <input id="inspStPreferManual" type="checkbox" ${st.preferManualUser ? 'checked' : ''} />
          Prefer manual person over NinjaOne / AD
        </label>
        <div class="field-row-2">
          <label>Name <input id="inspStManName" type="text" value="${esc(st.manualUserName)}" /></label>
          <label>Ext. <input id="inspStManExt" type="text" value="${esc(st.manualExtension)}" /></label>
        </div>
        <div class="field-row-2">
          <label>Title <input id="inspStManTitle" type="text" value="${esc(st.manualTitle)}" /></label>
          <label>Dept <input id="inspStManDept" type="text" value="${esc(st.manualDepartment)}" /></label>
        </div>
      </div>
    </div>

    <div style="display:flex;justify-content:space-between;gap:8px;">
      <button id="btnInspectEditFloor" class="btn btn-secondary btn-sm" type="button">Drag on Floor Plan</button>
      <button id="btnDeleteStation" class="btn btn-danger-ghost btn-sm" type="button">Remove from Floor</button>
    </div>
  `;

  const bindVal = (id, fn) => {
    const el = container.querySelector('#' + id);
    if (!el) return;
    if (['INPUT', 'TEXTAREA'].includes(el.tagName) && el.type !== 'checkbox') {
      el.addEventListener('input', () => actions.onDirty?.());
    }
    el.addEventListener('change', () => { fn(el.type === 'checkbox' ? el.checked : el.value); actions.onMutate(); });
  };

  bindVal('inspStLabel', v => st.label = v.trim() || 'Workstation');
  bindVal('inspStKind', v => st.kind = v);
  bindVal('inspStHost', v => st.hostname = v.trim());
  bindVal('inspStAsset', v => st.assetTag = v.trim());
  bindVal('inspStJack', v => st.portJack = v.trim());
  bindVal('inspStNotes', v => st.notes = v);
  bindVal('inspStPreferManual', v => st.preferManualUser = v);
  bindVal('inspStManName', v => st.manualUserName = v.trim());
  bindVal('inspStManExt', v => st.manualExtension = v.trim());
  bindVal('inspStManTitle', v => st.manualTitle = v.trim());
  bindVal('inspStManDept', v => st.manualDepartment = v.trim());

  container.querySelector('#inspStMoveFloor')?.addEventListener('change', (e) => {
    const [targetBId, targetFId] = e.target.value.split('|');
    if (targetBId && targetFId && (targetBId !== building.id || targetFId !== floor.id)) {
      actions.moveStation(building.id, floor.id, st.id, targetBId, targetFId);
    }
  });

  bindPublicIpActions(container, actions);
  container.querySelector('#btnCopyIp')?.addEventListener('click', () => {
    navigator.clipboard?.writeText(ninja.ipAddress);
    actions.toast(`Copied IP ${ninja.ipAddress}`);
  });

  container.querySelector('#btnAddAccessory')?.addEventListener('click', () => {
    const type = container.querySelector('#newAccType').value;
    const label = container.querySelector('#newAccLabel').value.trim();
    const model = container.querySelector('#newAccModel').value.trim();
    const serial = container.querySelector('#newAccSerial').value.trim();
    if (!label && !model) {
      actions.toast('Enter at least a label or model for the accessory.');
      return;
    }
    st.accessories = st.accessories || [];
    st.accessories.push({
      id: 'acc-' + Math.random().toString(36).slice(2, 9),
      type,
      label: label || type,
      model,
      serial,
      assetTag: '',
      notes: ''
    });
    actions.onMutate();
  });

  container.querySelectorAll('[data-del-acc]').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.delAcc, 10);
      st.accessories.splice(idx, 1);
      actions.onMutate();
    });
  });

  container.querySelector('#btnInspectEditFloor')?.addEventListener('click', () => {
    actions.openEditorFor(building.id, floor.id, { type: 'station', id: st.id });
  });

  container.querySelector('#btnDeleteStation')?.addEventListener('click', () => {
    floor.stations = floor.stations.filter(x => x.id !== st.id);
    actions.clearSelection();
    actions.onMutate();
    actions.toast('Removed workstation from floor');
  });
}

function renderRoomInspector(container, titleEl, building, floor, rm, actions) {
  titleEl.textContent = 'Room / Zone Properties';
  container.innerHTML = `
    <div class="insp-card">
      <div class="field-stack">
        <div class="field-row-2">
          <label>Room Name <input id="inspRmName" type="text" value="${esc(rm.name)}" /></label>
          <label>Room # <input id="inspRmNum" type="text" value="${esc(rm.roomNumber)}" /></label>
        </div>
        <div class="field-row-2">
          <label>Department <input id="inspRmDept" type="text" value="${esc(rm.department)}" /></label>
          <label>Zone Type
            <select id="inspRmType">
              ${['office', 'open', 'conference', 'lobby', 'hallway', 'utility'].map(t => `<option value="${t}" ${rm.type === t ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
          </label>
        </div>
        <label>Zone Fill Color
          <div class="swatch-row">
            ${ROOM_SWATCHES.map(c => `<button type="button" class="swatch ${rm.color === c ? 'active' : ''}" data-color="${c}" style="background:${c}"></button>`).join('')}
          </div>
        </label>
      </div>
    </div>
    <button id="btnDeleteRoom" class="btn btn-danger-ghost btn-sm" type="button">Delete Room</button>
  `;

  ['inspRmName', 'inspRmNum', 'inspRmDept'].forEach(id => {
    container.querySelector('#' + id)?.addEventListener('input', () => actions.onDirty?.());
  });
  container.querySelector('#inspRmName')?.addEventListener('change', e => { rm.name = e.target.value.trim(); actions.onMutate(); });
  container.querySelector('#inspRmNum')?.addEventListener('change', e => { rm.roomNumber = e.target.value.trim(); actions.onMutate(); });
  container.querySelector('#inspRmDept')?.addEventListener('change', e => { rm.department = e.target.value.trim(); actions.onMutate(); });
  container.querySelector('#inspRmType')?.addEventListener('change', e => { rm.type = e.target.value; actions.onMutate(); });
  container.querySelectorAll('.swatch').forEach(btn => {
    btn.addEventListener('click', () => { rm.color = btn.dataset.color; actions.onMutate(); });
  });
  container.querySelector('#btnDeleteRoom')?.addEventListener('click', () => {
    floor.rooms = floor.rooms.filter(x => x.id !== rm.id);
    actions.clearSelection();
    actions.onMutate();
  });
}

function renderWallInspector(container, titleEl, building, floor, wl, actions) {
  titleEl.textContent = 'Wall Segment';
  const len = Math.hypot(wl.x2 - wl.x1, wl.y2 - wl.y1).toFixed(2);
  container.innerHTML = `
    <div class="insp-card">
      <div class="field-stack">
        <div class="muted">Length: <strong>${len} m</strong> (drag endpoints in the canvas to resize)</div>
        <label>Wall Style
          <select id="inspWlKind">
            <option value="interior" ${wl.kind === 'interior' ? 'selected' : ''}>Interior Partition</option>
            <option value="exterior" ${wl.kind === 'exterior' ? 'selected' : ''}>Exterior Structural</option>
            <option value="glass" ${wl.kind === 'glass' ? 'selected' : ''}>Glass Partition</option>
            <option value="half" ${wl.kind === 'half' ? 'selected' : ''}>Half Wall / Counter</option>
          </select>
        </label>
        <div class="field-row-2">
          <label>Height (m) <input id="inspWlH" type="number" step="0.1" min="0.8" max="6" value="${wl.height || 2.5}" /></label>
          <label>Thickness (m) <input id="inspWlT" type="number" step="0.02" min="0.08" max="0.6" value="${wl.thickness || 0.18}" /></label>
        </div>
      </div>
    </div>
    <button id="btnDeleteWall" class="btn btn-danger-ghost btn-sm" type="button">Delete Wall</button>
  `;
  ['inspWlH', 'inspWlT'].forEach(id => {
    container.querySelector('#' + id)?.addEventListener('input', () => actions.onDirty?.());
  });
  container.querySelector('#inspWlKind')?.addEventListener('change', e => { wl.kind = e.target.value; actions.onMutate(); });
  container.querySelector('#inspWlH')?.addEventListener('change', e => { wl.height = Number(e.target.value) || 2.5; actions.onMutate(); });
  container.querySelector('#inspWlT')?.addEventListener('change', e => { wl.thickness = Number(e.target.value) || 0.18; actions.onMutate(); });
  container.querySelector('#btnDeleteWall')?.addEventListener('click', () => {
    floor.walls = floor.walls.filter(x => x.id !== wl.id);
    actions.clearSelection();
    actions.onMutate();
  });
}

function renderBuildingInspector(container, titleEl, b, state, actions) {
  titleEl.textContent = 'Building & Floors';
  const sortedFloors = [...(b.floors || [])].sort((a, z) => z.level - a.level);
  const locationOptions = [...new Set([
    ...(state.ninjaConfig?.discoveredLocations || []),
    ...(state.ninjaDevices || []).map(d => d.locationTag)
  ].filter(Boolean))].sort((a, z) => a.localeCompare(z));

  const ipCounts = new Map();
  const siteKey = (b.ninjaLocation || b.code || '').trim().toLowerCase();
  for (const d of state.ninjaDevices || []) {
    const ip = String(d.publicIp || '').trim();
    if (!ip) continue;
    const prev = ipCounts.get(ip) || { ip, total: 0, siteHits: 0 };
    prev.total++;
    if (siteKey && String(d.locationTag || '').trim().toLowerCase() === siteKey) prev.siteHits++;
    ipCounts.set(ip, prev);
  }
  const publicIpSuggestions = [...ipCounts.values()]
    .sort((a, z) => (z.siteHits - a.siteHits) || (z.total - a.total) || a.ip.localeCompare(z.ip))
    .slice(0, 15);
  const knownEntries = actions.getKnownPublicIpEntries ? actions.getKnownPublicIpEntries() : [];
  const knownChipsHtml = knownEntries.length
    ? knownEntries.map(e => `
        <span class="known-ip-chip">
          <span class="mono">${esc(e.ip)}</span>
          ${e.owners?.length ? `<span class="known-ip-owner">${esc(e.owners.join(', '))}</span>` : ''}
          ${!e.isBuildingOwned && e.isExtraOrgIp ? `<button type="button" class="known-ip-remove" data-untrust-ip="${esc(e.ip)}" title="Remove trusted IP">✕</button>` : ''}
        </span>`).join('')
    : '<span class="muted">No known public IPs configured yet.</span>';

  container.innerHTML = `
    <div class="insp-card">
      <div class="insp-section-title"><span>Facility Profile</span></div>
      <div class="field-stack">
        <div class="field-row-2">
          <label>Building Name <input id="inspBName" type="text" value="${esc(b.name)}" /></label>
          <label>Code <input id="inspBCode" type="text" value="${esc(b.code)}" /></label>
        </div>
        <label>NinjaOne Location Match (exact CSV / API Location)
          <input id="inspBNinjaLoc" type="text" list="ninjaLocationsList" value="${esc(b.ninjaLocation || '')}" placeholder="e.g. MainOffice, Annex" />
          <datalist id="ninjaLocationsList">
            ${locationOptions.map(l => `<option value="${esc(l)}"></option>`).join('')}
          </datalist>
        </label>
        <label>Public WAN IP(s) <span class="muted">(comma-separated if failover)</span>
          <input id="inspBPublicIp" type="text" list="bldgPublicIpList" value="${esc(b.publicIp || '')}" placeholder="e.g. 203.0.113.10" />
          <datalist id="bldgPublicIpList">
            ${publicIpSuggestions.map(s => `<option value="${esc(s.ip)}">${s.siteHits ? `${s.siteHits} at ${esc(b.code || b.name)} · ` : ''}${s.total} device(s)</option>`).join('')}
          </datalist>
        </label>
        <label>Address
          <div style="display:flex;gap:6px;">
            <input id="inspBAddr" type="text" value="${esc(b.address)}" style="flex:1;" />
            <button id="btnGeocodeAddr" class="btn btn-secondary btn-xs" type="button" title="Snap building to this address on satellite">Locate</button>
          </div>
        </label>
        <label>Departments <input id="inspBDept" type="text" value="${esc(b.department)}" /></label>
        <div class="field-row-2">
          <label>Width (m) <input id="inspBW" type="number" min="8" max="150" value="${b.widthMeters}" /></label>
          <label>Depth (m) <input id="inspBD" type="number" min="8" max="150" value="${b.depthMeters}" /></label>
        </div>
        <div class="field-row-2">
          <label>Rotation (°) <input id="inspBRot" type="number" min="0" max="359" value="${Math.round(b.bearingDeg || 0)}" /></label>
          <label>Roof Color <input id="inspBCol" type="color" value="${b.color || '#2563eb'}" style="height:32px;padding:2px;" /></label>
        </div>
        <label>Notes <textarea id="inspBNotes">${esc(b.notes)}</textarea></label>
      </div>
    </div>

    <div class="insp-card">
      <div class="insp-section-title">
        <span>Organization Known Public IPs (${knownEntries.length})</span>
      </div>
      <div class="known-ip-list">${knownChipsHtml}</div>
    </div>

    <div class="insp-card">
      <div class="insp-section-title">
        <span>Stories / Levels (${sortedFloors.length})</span>
        <button id="btnAddFloorInBldg" class="btn btn-secondary btn-xs" type="button">+ Add Level</button>
      </div>
      ${sortedFloors.map(f => `
        <div class="acc-item">
          <div>
            <div class="acc-title">${esc(f.shortLabel)} — ${esc(f.name)}</div>
            <div class="acc-sub">${(f.stations || []).length} workstations</div>
          </div>
          <div style="display:flex;gap:4px;">
            <button class="btn btn-ghost btn-xs" data-edit-fl="${esc(f.id)}" type="button">Edit</button>
            ${sortedFloors.length > 1 ? `<button class="icon-btn" data-del-fl="${esc(f.id)}" title="Delete floor">✕</button>` : ''}
          </div>
        </div>
      `).join('')}
    </div>

    <div style="display:flex;justify-content:space-between;gap:8px;">
      <button id="btnBldgAlignSat" class="btn btn-secondary btn-sm" type="button">Align on Satellite</button>
      <button id="btnDeleteBuilding" class="btn btn-danger-ghost btn-sm" type="button">Delete Building</button>
    </div>
  `;

  const bindVal = (id, fn) => {
    const el = container.querySelector('#' + id);
    if (!el) return;
    if (['INPUT', 'TEXTAREA'].includes(el.tagName) && el.type !== 'color') {
      el.addEventListener('input', () => actions.onDirty?.());
    }
    el?.addEventListener('change', e => { fn(e.target.value); actions.onMutate(); });
  };
  bindVal('inspBName', v => b.name = v.trim() || 'Building');
  bindVal('inspBCode', v => b.code = v.trim() || 'BLDG');
  bindVal('inspBNinjaLoc', v => b.ninjaLocation = v.trim());
  bindVal('inspBPublicIp', v => b.publicIp = v.trim());
  bindVal('inspBAddr', v => b.address = v.trim());
  container.querySelectorAll('[data-untrust-ip]').forEach(btn => {
    btn.addEventListener('click', () => {
      const ip = btn.dataset.untrustIp;
      if (ip) actions.untrustPublicIp?.(ip);
    });
  });
  bindVal('inspBDept', v => b.department = v.trim());
  bindVal('inspBW', v => b.widthMeters = Math.max(8, Number(v) || 24));
  bindVal('inspBD', v => b.depthMeters = Math.max(8, Number(v) || 18));
  bindVal('inspBRot', v => b.bearingDeg = ((Number(v) || 0) % 360 + 360) % 360);
  bindVal('inspBCol', v => b.color = v);
  bindVal('inspBNotes', v => b.notes = v);

  container.querySelector('#btnGeocodeAddr')?.addEventListener('click', async () => {
    const addr = container.querySelector('#inspBAddr')?.value.trim();
    if (!addr) { actions.toast('Enter a street address first.'); return; }
    try {
      const url = 'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=' +
        encodeURIComponent(addr) + '&maxLocations=1&f=json';
      const resp = await fetch(url);
      const data = await resp.json();
      const hit = data?.candidates?.[0];
      if (!hit?.location) throw new Error('Address not found.');
      b.address = addr;
      b.origin = { lng: hit.location.x, lat: hit.location.y };
      actions.onMutate();
      actions.flyToBuilding?.(b.id);
      actions.toast(`Located: ${hit.address}`);
    } catch (err) {
      actions.toast(`Could not geocode address: ${err.message}`);
    }
  });

  container.querySelector('#btnAddFloorInBldg')?.addEventListener('click', () => actions.addFloor(b.id));
  container.querySelector('#btnBldgAlignSat')?.addEventListener('click', () => actions.startAlignBuilding(b.id));
  container.querySelector('#btnDeleteBuilding')?.addEventListener('click', () => {
    if (!confirm(`Delete "${b.name}" and all of its floor plans?`)) return;
    actions.deleteBuilding(b.id);
  });

  container.querySelectorAll('[data-edit-fl]').forEach(btn => {
    btn.addEventListener('click', () => actions.openEditorFor(b.id, btn.dataset.editFl, null));
  });
  container.querySelectorAll('[data-del-fl]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!confirm('Delete this floor and its desks/walls?')) return;
      if (actions.deleteFloor) {
        actions.deleteFloor(b.id, btn.dataset.delFl);
      } else {
        b.floors = b.floors.filter(f => f.id !== btn.dataset.delFl);
        actions.onMutate();
      }
    });
  });
}

function getInitials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return parts[0].slice(0, 2).toUpperCase();
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
