import {
  localToLngLat,
  buildBuildingsShellGeoJson,
  buildInteriorGeoJson
} from './geo.js';

const SATELLITE_TILES = [
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
];

export class MapViewController {
  constructor(containerId, callbacks) {
    this.containerId = containerId;
    this.cb = callbacks;
    this.map = null;
    this.ready = false;
    this.is3D = true;
    this.stackMode = false;
    this.showAllFloorIcons = true;
    this.extIpOnly = false;
    this.aligningBuildingId = null;
    this.placingNewBuilding = false;

    this.buildingMarkers = [];
    this.interiorMarkers = [];
    this.alignHandleMarker = null;
    this.leaderSvg = null;
    this.layoutRaf = null;

    this.lastBuildings = [];
    this.focusedBuildingId = null;
    this.activeFloorId = null;
    this.selectedEntityId = null;
  }

  init(initialCenter, initialZoom) {
    if (typeof window.maplibregl === 'undefined') {
      document.getElementById(this.containerId).innerHTML = `
        <div style="display:flex;align-items:center;justify-content:center;height:100%;color:#e2e8f0;padding:24px;text-align:center;">
          <div>
            <h3>MapLibre GL JS failed to load</h3>
            <p style="color:#94a3b8;max-width:460px;">Check internet connectivity for unpkg.com or switch to Floor Plan Editor mode to work offline.</p>
          </div>
        </div>`;
      return;
    }

    this.map = new window.maplibregl.Map({
      container: this.containerId,
      center: [initialCenter.lng, initialCenter.lat],
      zoom: initialZoom || 13.7,
      pitch: 46,
      bearing: -10,
      maxZoom: 22.5,
      antialias: true,
      style: {
        version: 8,
        glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
        sources: {
          satellite: {
            type: 'raster',
            tiles: SATELLITE_TILES,
            tileSize: 256,
            attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
            maxzoom: 19
          }
        },
        layers: [
          {
            id: 'satellite-layer',
            type: 'raster',
            source: 'satellite',
            paint: { 'raster-opacity': 1 }
          }
        ]
      }
    });

    this.map.addControl(new window.maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    this.map.addControl(new window.maplibregl.ScaleControl({ maxWidth: 120, unit: 'imperial' }), 'bottom-left');

    this.map.on('load', () => {
      this.ready = true;
      this.ensureLeaderSvg();
      this.ensureLayers();
      this.wireMapInteractions();
      if (this.lastBuildings.length) {
        this.render(this.lastBuildings, this.focusedBuildingId, this.activeFloorId, this.selectedEntityId, { showAllFloorIcons: this.showAllFloorIcons, extIpOnly: this.extIpOnly });
      }
    });
  }

  set3D(enabled) {
    this.is3D = enabled;
    if (!this.map) return;
    this.map.easeTo({ pitch: enabled ? 52 : 0, duration: 450 });
  }

  ensureLeaderSvg() {
    if (!this.map || this.leaderSvg) return;
    const container = this.map.getContainer();
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'map-leader-svg');
    svg.setAttribute('aria-hidden', 'true');
    const canvasContainer = container.querySelector('.maplibregl-canvas-container');
    if (canvasContainer && canvasContainer.nextSibling) {
      container.insertBefore(svg, canvasContainer.nextSibling);
    } else if (canvasContainer) {
      canvasContainer.after(svg);
    } else {
      container.appendChild(svg);
    }
    this.leaderSvg = svg;
  }

  setStackMode(enabled) {
    this.stackMode = enabled;
    if (this.lastBuildings.length) {
      this.render(this.lastBuildings, this.focusedBuildingId, this.activeFloorId, this.selectedEntityId, { showAllFloorIcons: this.showAllFloorIcons, extIpOnly: this.extIpOnly });
    }
    if (enabled && this.map) {
      this.map.easeTo({ pitch: 62, duration: 450 });
    }
  }

  ensureLayers() {
    const m = this.map;
    if (!m || m.getSource('buildings-shell')) return;

    const emptyFc = { type: 'FeatureCollection', features: [] };

    m.addSource('buildings-shell', { type: 'geojson', data: emptyFc });
    m.addSource('interior-plates', { type: 'geojson', data: emptyFc });
    m.addSource('interior-rooms', { type: 'geojson', data: emptyFc });
    m.addSource('interior-room-labels', { type: 'geojson', data: emptyFc });
    m.addSource('interior-walls', { type: 'geojson', data: emptyFc });
    m.addSource('interior-blocks', { type: 'geojson', data: emptyFc });

    // 3D building exterior shells
    m.addLayer({
      id: 'buildings-shell-fill',
      type: 'fill-extrusion',
      source: 'buildings-shell',
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': ['get', 'height'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-opacity': ['case', ['get', 'isFocused'], 0.25, 0.72]
      }
    });

    m.addLayer({
      id: 'buildings-shell-outline',
      type: 'line',
      source: 'buildings-shell',
      paint: {
        'line-color': ['case',
          ['get', 'isFocused'], '#38bdf8',
          ['get', 'isVirtualStaleAnnex'], '#fbbf24',
          ['get', 'isVirtualUnplacedAnnex'], '#38bdf8',
          '#ffffff'
        ],
        'line-width': ['case', ['get', 'isFocused'], 3, 1.5],
        'line-opacity': 0.9
      }
    });

    // 2.5D Interior Floor Plate
    m.addLayer({
      id: 'interior-plates-extrusion',
      type: 'fill-extrusion',
      source: 'interior-plates',
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-height': ['get', 'height'],
        'fill-extrusion-opacity': ['get', 'opacity']
      }
    });

    // 2.5D Color-coded Rooms
    m.addLayer({
      id: 'interior-rooms-extrusion',
      type: 'fill-extrusion',
      source: 'interior-rooms',
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-height': ['get', 'height'],
        'fill-extrusion-opacity': 0.92
      }
    });

    // Simple 2.5D Extruded Interior & Exterior Walls
    m.addLayer({
      id: 'interior-walls-extrusion',
      type: 'fill-extrusion',
      source: 'interior-walls',
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-height': ['get', 'height'],
        'fill-extrusion-opacity': 0.92
      }
    });

    // 2.5D Workstation Blocks
    m.addLayer({
      id: 'interior-blocks-extrusion',
      type: 'fill-extrusion',
      source: 'interior-blocks',
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-height': ['get', 'height'],
        'fill-extrusion-opacity': 0.95
      }
    });

    // Room Labels
    m.addLayer({
      id: 'interior-room-labels-layer',
      type: 'symbol',
      source: 'interior-room-labels',
      minzoom: 17.5,
      layout: {
        'text-field': ['get', 'label'],
        'text-size': 11,
        'text-font': ['Noto Sans Bold'],
        'text-allow-overlap': false,
        'text-anchor': 'center'
      },
      paint: {
        'text-color': '#1e293b',
        'text-halo-color': '#ffffff',
        'text-halo-width': 1.5
      }
    });
  }

  wireMapInteractions() {
    const m = this.map;

    m.on('click', 'buildings-shell-fill', (e) => {
      if (this.placingNewBuilding) return;
      const feat = e.features?.[0];
      if (!feat) return;
      const bId = feat.properties.id;
      if (bId && bId !== this.focusedBuildingId) {
        this.cb.onSelectBuilding(bId, true);
      }
    });

    m.on('mouseenter', 'buildings-shell-fill', () => {
      if (!this.placingNewBuilding) m.getCanvas().style.cursor = 'pointer';
    });
    m.on('mouseleave', 'buildings-shell-fill', () => {
      if (!this.placingNewBuilding) m.getCanvas().style.cursor = '';
    });

    m.on('click', 'interior-blocks-extrusion', (e) => {
      const feat = e.features?.[0];
      if (!feat) return;
      const { id, floorId } = feat.properties;
      this.cb.onSelectStation(this.focusedBuildingId, floorId, id);
    });

    m.on('click', 'interior-plates-extrusion', (e) => {
      if (!this.stackMode) return;
      const feat = e.features?.[0];
      if (!feat) return;
      const floorId = feat.properties.floorId;
      if (floorId && floorId !== this.activeFloorId) {
        this.cb.onSelectFloor(floorId);
      }
    });

    m.on('click', (e) => {
      if (!this.placingNewBuilding) return;
      this.placingNewBuilding = false;
      m.getCanvas().style.cursor = '';
      this.cb.onPlaceNewBuilding(e.lngLat.lng, e.lngLat.lat);
    });

    m.on('move', () => this.scheduleMarkerLayout());
    m.on('resize', () => this.scheduleMarkerLayout());

    // Automatic zoom-in / zoom-out building focus
    m.on('moveend', () => {
      if (!this.lastBuildings.length || this.placingNewBuilding || this.aligningBuildingId) return;
      const z = m.getZoom();
      if (z >= 18.6 && !this.focusedBuildingId) {
        const c = m.getCenter();
        let nearest = null;
        let bestDist = Infinity;
        for (const b of this.lastBuildings) {
          if (b.isVirtualAnnex || b.isVirtualStaleAnnex) continue;
          const d = Math.hypot((b.origin.lng - c.lng) * 85000, (b.origin.lat - c.lat) * 111320);
          if (d < 45 && d < bestDist) {
            bestDist = d;
            nearest = b;
          }
        }
        if (nearest) {
          this.cb.onSelectBuilding(nearest.id, false);
        }
      } else if (z < 16.5 && this.focusedBuildingId && !this.stackMode) {
        this.cb.onClearFocus();
      }
    });
  }

  startPlacingNewBuilding() {
    this.placingNewBuilding = true;
    if (this.map) this.map.getCanvas().style.cursor = 'crosshair';
  }

  cancelPlacingNewBuilding() {
    this.placingNewBuilding = false;
    if (this.map) this.map.getCanvas().style.cursor = '';
  }

  flyToTown(campus) {
    if (!this.map || !campus) return;
    this.map.flyTo({
      center: [campus.defaultCenter.lng, campus.defaultCenter.lat],
      zoom: campus.defaultZoom || 13.7,
      pitch: this.is3D ? 44 : 0,
      bearing: -10,
      duration: 900
    });
  }

  flyToBuilding(building) {
    if (!this.map || !building) return;
    this.map.flyTo({
      center: [building.origin.lng, building.origin.lat],
      zoom: 19.5,
      pitch: this.is3D ? 54 : 0,
      bearing: building.bearingDeg ? -building.bearingDeg : 0,
      duration: 950
    });
  }

  flyToLocalPoint(building, x, y) {
    if (!this.map || !building) return;
    const coord = localToLngLat(building.origin, building.bearingDeg, x, y);
    this.map.flyTo({
      center: coord,
      zoom: 20.5,
      pitch: this.is3D ? 52 : 0,
      duration: 750
    });
  }

  startAligningBuilding(building, onDragMove) {
    this.aligningBuildingId = building.id;
    this.clearAlignHandle();
    if (!this.map) return;

    this.map.flyTo({
      center: [building.origin.lng, building.origin.lat],
      zoom: 19.6,
      pitch: 0,
      bearing: 0,
      duration: 500
    });

    const el = document.createElement('div');
    el.className = 'align-handle';
    el.title = 'Drag to move building footprint center over the real roof';

    this.alignHandleMarker = new window.maplibregl.Marker({ element: el, draggable: true })
      .setLngLat([building.origin.lng, building.origin.lat])
      .addTo(this.map);

    this.alignHandleMarker.on('drag', () => {
      const pos = this.alignHandleMarker.getLngLat();
      onDragMove(pos.lng, pos.lat);
    });
  }

  stopAligningBuilding() {
    this.aligningBuildingId = null;
    this.clearAlignHandle();
    if (this.map && this.is3D) {
      this.map.easeTo({ pitch: 52, duration: 400 });
    }
  }

  clearAlignHandle() {
    if (this.alignHandleMarker) {
      this.alignHandleMarker.remove();
      this.alignHandleMarker = null;
    }
  }

  render(buildingsOrCampus, focusedBuildingId, activeFloorId, selectedEntityId, opts = {}) {
    if (typeof opts?.showAllFloorIcons === 'boolean') {
      this.showAllFloorIcons = opts.showAllFloorIcons;
    }
    if (typeof opts?.extIpOnly === 'boolean') {
      this.extIpOnly = opts.extIpOnly;
    }
    const buildings = Array.isArray(buildingsOrCampus)
      ? buildingsOrCampus
      : (buildingsOrCampus?.buildings || []);
    this.lastBuildings = buildings;
    this.focusedBuildingId = focusedBuildingId;
    this.activeFloorId = activeFloorId;
    this.selectedEntityId = selectedEntityId;

    if (!this.map || !this.ready) return;
    this.ensureLeaderSvg();

    this.map.getSource('buildings-shell').setData(
      buildBuildingsShellGeoJson(buildings, focusedBuildingId)
    );

    // Building Pins (for unfocused buildings & virtual stale annexes)
    this.clearMarkers(this.buildingMarkers);
    for (const b of buildings) {
      if (b.id === focusedBuildingId) continue;
      const el = document.createElement('div');
      if (b.isVirtualStaleAnnex) {
        const annexStations = (b.floors || []).flatMap(f => f.stations || []);
        const deskCount = annexStations.length;
        const extCount = annexStations.filter(st => this.cb.resolveStation(st)?.isExternalPublicIp).length;
        const extSpan = extCount > 0 ? `<span class="bldg-pin-ext" title="${extCount} with external public IP">${extCount} EXT</span>` : '';
        el.className = 'bldg-pin bldg-pin-stale' + (extCount > 0 ? ' has-ext-ip' : '') + (this.extIpOnly && extCount === 0 ? ' ext-dimmed' : '');
        el.innerHTML = `<span class="color-dot" style="background:#f59e0b"></span><span>Stale (&gt;30d)</span><span class="bldg-pin-sub">${deskCount}</span>${extSpan}`;
        el.title = `${b.name} — ${deskCount} workstation(s) offline >30 days${extCount ? ` · ${extCount} with external public IP` : ''}`;
      } else if (b.isVirtualUnplacedAnnex) {
        const annexStations = (b.floors || []).flatMap(f => f.stations || []);
        const deskCount = annexStations.length;
        const extCount = annexStations.filter(st => this.cb.resolveStation(st)?.isExternalPublicIp).length;
        const extSpan = extCount > 0 ? `<span class="bldg-pin-ext" title="${extCount} with external public IP">${extCount} EXT</span>` : '';
        el.className = 'bldg-pin bldg-pin-unplaced' + (extCount > 0 ? ' has-ext-ip' : '') + (this.extIpOnly && extCount === 0 ? ' ext-dimmed' : '');
        el.innerHTML = `<span class="color-dot" style="background:#38bdf8"></span><span>Unplaced</span><span class="bldg-pin-sub">${deskCount}</span>${extSpan}`;
        el.title = `${b.name} — ${deskCount} unplaced workstation(s) assigned to this site${extCount ? ` · ${extCount} with external public IP` : ''}`;
      } else {
        const floorsCount = (b.floors || []).length;
        let deskCount = 0;
        let extCount = 0;
        let extOnlineCount = 0;
        for (const f of b.floors || []) {
          for (const st of f.stations || []) {
            const res = this.cb.resolveStation(st);
            if (res?.status === 'Stale') continue;
            deskCount++;
            if (res?.isExternalPublicIp) {
              extCount++;
              if (res.status === 'Online') extOnlineCount++;
            }
          }
        }
        const extTitle = extCount > 0
          ? `${extCount} workstation(s) on external public IP (${extOnlineCount} online)`
          : '';
        const extSpan = extCount > 0
          ? `<span class="bldg-pin-ext" title="${extTitle}">${extCount} EXT</span>`
          : '';
        el.className = 'bldg-pin' + (extCount > 0 ? ' has-ext-ip' : '') + (this.extIpOnly && extCount === 0 ? ' ext-dimmed' : '');
        el.innerHTML = `<span class="color-dot" style="background:${b.color || '#2563eb'}"></span><span>${escapeHtml(b.name)}</span><span class="bldg-pin-sub">${floorsCount}F · ${deskCount}</span>${extSpan}`;
        if (extTitle) el.title = `${b.name} — ${extTitle}`;
      }
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.cb.onSelectBuilding(b.id, true);
      });
      const marker = new window.maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([b.origin.lng, b.origin.lat])
        .addTo(this.map);
      this.buildingMarkers.push(marker);
    }

    // Active Building 2.5D Interior
    const focusedBldg = buildings.find(b => b.id === focusedBuildingId) || null;
    const isStaleAnnex = !!focusedBldg?.isVirtualStaleAnnex;
    const isVirtualAnnex = !!focusedBldg?.isVirtualAnnex || isStaleAnnex;
    const interior = buildInteriorGeoJson(
      focusedBldg,
      activeFloorId,
      this.stackMode,
      (st) => this.cb.resolveStation(st),
      {
        filterStation: (st, resolved) => isStaleAnnex || resolved?.status !== 'Stale',
        extIpOnly: this.extIpOnly
      }
    );

    this.map.getSource('interior-plates').setData(interior.floorPlates);
    this.map.getSource('interior-rooms').setData(interior.rooms);
    this.map.getSource('interior-room-labels').setData(interior.roomLabels);
    this.map.getSource('interior-walls').setData(interior.walls);
    this.map.getSource('interior-blocks').setData(interior.blocks3d);

    // Crisp Clickable HTML Markers (all floors simultaneously by default, or active floor only)
    this.clearMarkers(this.interiorMarkers);
    this.clearLeaderLines();

    if (focusedBldg) {
      const sortedFloors = [...(focusedBldg.floors || [])].sort((a, b) => a.level - b.level);
      const isMultiFloor = !isVirtualAnnex && sortedFloors.length > 1;
      const floorsToPin = (this.stackMode || this.showAllFloorIcons)
        ? sortedFloors.map((floor, floorIdx) => ({ floor, floorIdx }))
        : sortedFloors
            .map((floor, floorIdx) => ({ floor, floorIdx }))
            .filter(({ floor }) => floor.id === activeFloorId);

      // Process inactive floors first so active floor pins naturally layer on top
      floorsToPin.sort((a, b) => {
        const aAct = a.floor.id === activeFloorId ? 1 : 0;
        const bAct = b.floor.id === activeFloorId ? 1 : 0;
        if (aAct !== bAct) return aAct - bAct;
        return a.floorIdx - b.floorIdx;
      });

      for (const { floor, floorIdx } of floorsToPin) {
        const isActiveFloor = floor.id === activeFloorId;
        const floorShort = floor.shortLabel || `F${floor.level}`;
        for (const st of floor.stations || []) {
          const resolved = this.cb.resolveStation(st);
          if (!isStaleAnnex && resolved.status === 'Stale') continue;

          const isGear = st.kind === 'printer' || st.kind === 'kiosk' || st.kind === 'av';
          const isExtIp = !isGear && !!resolved.isExternalPublicIp;
          const statusClass =
            isGear ? 'pin-gear' :
            resolved.status === 'Online' ? 'pin-online' :
            resolved.status === 'Offline' ? 'pin-offline' :
            resolved.status === 'Stale' ? 'pin-stale' : 'pin-unlinked';
          const statusColor =
            isExtIp ? '#c026d3' :
            isGear ? '#7c3aed' :
            resolved.status === 'Online' ? '#16a34a' :
            resolved.status === 'Offline' ? '#dc2626' :
            resolved.status === 'Stale' ? '#d97706' : '#64748b';

          const isSelected = selectedEntityId === st.id;
          const hasAlert = (resolved.alertCount || 0) > 0;

          const wrapEl = document.createElement('div');
          wrapEl.className = 'map-pin-anchor';
          const baseZ = isSelected ? 20 : (this.extIpOnly ? (isExtIp ? 12 : 1) : (isActiveFloor ? 6 : 3));
          wrapEl.style.zIndex = String(baseZ);

          const pillEl = document.createElement('div');
          pillEl.className = `map-pin ${statusClass}`
            + (isExtIp ? ' has-ext-ip' : '')
            + (this.extIpOnly && !isExtIp ? ' ext-dimmed' : '')
            + (hasAlert ? ' has-alert' : '')
            + (isSelected ? ' selected' : '')
            + (!isActiveFloor && !this.stackMode ? ' other-floor' : '');

          const shortText = this.cb.getStationMapLabel
            ? this.cb.getStationMapLabel(st, resolved)
            : (st.hostname || st.label || resolved.displayName);
          const floorTag = isMultiFloor
            ? `<span class="pin-floor-tag pin-fl-${Math.min(3, floorIdx + 1)}">${escapeHtml(floorShort)}</span>`
            : '';
          const extBadge = isExtIp
            ? `<span class="pin-ext-badge" title="External Public IP: ${escapeHtml(resolved.publicIp)}"><svg viewBox="0 0 16 16" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M1.8 8h12.4M8 1.8c1.7 1.8 2.6 4 2.6 6.2S9.7 12.4 8 14.2M8 1.8C6.3 3.6 5.4 5.8 5.4 8s.9 4.4 2.6 6.2"/></svg>EXT</span>`
            : '';
          const alertBadge = hasAlert
            ? `<span class="pin-alert-badge" title="${resolved.alertCount} active NinjaOne alert(s)">!${resolved.alertCount}</span>`
            : '';
          pillEl.innerHTML = `<span class="pin-dot"></span>${floorTag}<span>${escapeHtml(shortText)}</span>${extBadge}${alertBadge}`;

          const publicIpTip = isExtIp
            ? `External Public IP: ${resolved.publicIp}`
            : (resolved.publicIp ? `Public IP: ${resolved.publicIp}${resolved.publicIpOwner ? ' (' + resolved.publicIpOwner + ')' : ''}` : '');
          const tipParts = [
            isMultiFloor ? floorShort : '',
            st.hostname || st.label,
            resolved.displayName && resolved.displayName !== st.hostname ? resolved.displayName : '',
            resolved.ninjaDevice?.model,
            resolved.status,
            publicIpTip,
            resolved.ninjaDevice?.lastContact ? `Last online: ${resolved.ninjaDevice.lastContact}` : '',
            resolved.needsReboot ? 'Needs Reboot' : '',
            resolved.maintenanceStatus ? `Maintenance: ${resolved.maintenanceStatus}` : '',
            hasAlert ? `${resolved.alertCount} alert(s): ${resolved.alerts.map(a => a.conditionName || a.subject || a.sourceType || a.message).filter(Boolean).slice(0, 2).join('; ')}` : ''
          ].filter(Boolean);
          pillEl.title = tipParts.join(' · ');

          pillEl.addEventListener('mouseenter', () => { wrapEl.style.zIndex = '30'; });
          pillEl.addEventListener('mouseleave', () => { wrapEl.style.zIndex = String(baseZ); });
          pillEl.addEventListener('click', (ev) => {
            ev.stopPropagation();
            this.cb.onSelectStation(focusedBldg.id, floor.id, st.id);
          });

          wrapEl.appendChild(pillEl);

          const coord = localToLngLat(focusedBldg.origin, focusedBldg.bearingDeg, st.x, st.y);
          const marker = new window.maplibregl.Marker({ element: wrapEl, anchor: 'center' })
            .setLngLat(coord)
            .addTo(this.map);

          this.interiorMarkers.push({
            marker,
            wrapEl,
            pillEl,
            lngLat: coord,
            floorIndex: floorIdx,
            floorLevel: floor.level,
            isActiveFloor,
            isSelected,
            baseElevMeters: this.stackMode ? floorIdx * 5.6 : 0,
            statusColor,
            w: 0,
            h: 0
          });
        }
      }

      this.layoutInteriorMarkers();
      this.scheduleMarkerLayout();
    }
  }

  scheduleMarkerLayout() {
    if (this.layoutRaf !== null) return;
    this.layoutRaf = requestAnimationFrame(() => {
      this.layoutRaf = null;
      this.layoutInteriorMarkers();
    });
  }

  layoutInteriorMarkers() {
    if (!this.map || !this.interiorMarkers.length) {
      this.clearLeaderLines();
      return;
    }

    const focusedBldg = this.lastBuildings.find(b => b.id === this.focusedBuildingId) || null;
    let pxPerMeter = 0;
    let sinPitch = 0;
    if (this.stackMode && focusedBldg) {
      const p0 = this.map.project([focusedBldg.origin.lng, focusedBldg.origin.lat]);
      const p1 = this.map.project(localToLngLat(focusedBldg.origin, focusedBldg.bearingDeg, 1, 0));
      pxPerMeter = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      sinPitch = Math.sin((this.map.getPitch() * Math.PI) / 180);
    }

    const nodes = this.interiorMarkers.map((item, idx) => {
      if (!item.w || !item.h) {
        const ow = item.pillEl.offsetWidth;
        const oh = item.pillEl.offsetHeight;
        if (ow > 0 && oh > 0) {
          item.w = ow;
          item.h = oh;
        }
      }
      const w = item.w || 68;
      const h = item.h || 22;

      const pt = this.map.project(item.lngLat);
      const elevY = this.stackMode ? -(item.baseElevMeters * pxPerMeter * sinPitch) : 0;
      const ax = pt.x;
      const ay = pt.y + elevY;

      return {
        idx,
        item,
        ptX: pt.x,
        ptY: pt.y,
        ax,
        ay,
        x: ax,
        y: ay + (this.stackMode ? 0 : -item.floorIndex * 7),
        w,
        h,
        wMove: item.isSelected ? 0.35 : (item.isActiveFloor ? 0.46 : 0.54)
      };
    });

    const PAD_X = 6;
    const PAD_Y = 5;
    const ITERATIONS = 28;
    const SPRING_END = 20;
    const MAX_DISP = 115;

    for (let iter = 0; iter < ITERATIONS; iter++) {
      let anyOverlap = false;

      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const minX = (a.w + b.w) / 2 + PAD_X;
          const minY = (a.h + b.h) / 2 + PAD_Y;
          const ox = minX - Math.abs(dx);
          const oy = minY - Math.abs(dy);

          if (ox > 0 && oy > 0) {
            anyOverlap = true;
            const totalW = a.wMove + b.wMove;
            const ratioA = a.wMove / totalW;
            const ratioB = b.wMove / totalW;

            if (oy <= ox * 0.85) {
              let dirY = dy === 0 ? 0 : (dy > 0 ? 1 : -1);
              if (dirY === 0) {
                if (a.item.floorIndex !== b.item.floorIndex) {
                  dirY = b.item.floorIndex > a.item.floorIndex ? -1 : 1;
                } else {
                  dirY = (a.idx % 2 === 0) ? 1 : -1;
                }
              }
              a.y -= dirY * oy * ratioA;
              b.y += dirY * oy * ratioB;
              if (Math.abs(dx) < 8) {
                const fan = ((a.idx + b.idx) % 2 === 0 ? 1 : -1) * 0.8;
                a.x -= fan * ratioA;
                b.x += fan * ratioB;
              }
            } else {
              let dirX = dx === 0 ? ((a.idx % 2 === 0) ? 1 : -1) : (dx > 0 ? 1 : -1);
              a.x -= dirX * ox * ratioA;
              b.x += dirX * ox * ratioB;
            }
          }
        }
      }

      if (iter < SPRING_END) {
        for (const n of nodes) {
          n.x += (n.ax - n.x) * 0.08;
          n.y += (n.ay - n.y) * 0.08;
        }
      }

      for (const n of nodes) {
        const vx = n.x - n.ax;
        const vy = n.y - n.ay;
        const dist = Math.hypot(vx, vy);
        if (dist > MAX_DISP) {
          const s = MAX_DISP / dist;
          n.x = n.ax + vx * s;
          n.y = n.ay + vy * s;
        }
      }

      if (!anyOverlap && iter >= 4) break;
    }

    const svgParts = [];
    for (const n of nodes) {
      n.item.marker.setOffset([Math.round(n.x - n.ptX), Math.round(n.y - n.ptY)]);

      const disp = Math.hypot(n.x - n.ax, n.y - n.ay);
      if (disp > 10) {
        const isOther = !n.item.isActiveFloor && !this.stackMode;
        const dashAttr = isOther ? ' stroke-dasharray="3,2.5"' : '';
        const opacity = isOther ? '0.68' : '0.88';
        const ax = n.ax.toFixed(1);
        const ay = n.ay.toFixed(1);
        const nx = n.x.toFixed(1);
        const ny = n.y.toFixed(1);
        svgParts.push(
          `<line x1="${ax}" y1="${ay}" x2="${nx}" y2="${ny}" stroke="rgba(255,255,255,${isOther ? '0.55' : '0.82'})" stroke-width="2.6" stroke-linecap="round"${dashAttr} />`,
          `<line x1="${ax}" y1="${ay}" x2="${nx}" y2="${ny}" stroke="rgba(15,23,42,${opacity})" stroke-width="1.25" stroke-linecap="round"${dashAttr} />`,
          `<circle cx="${ax}" cy="${ay}" r="3.2" fill="${n.item.statusColor}" stroke="#ffffff" stroke-width="1.3" />`
        );
      }
    }

    if (this.leaderSvg) {
      this.leaderSvg.innerHTML = svgParts.join('');
    }
  }

  clearLeaderLines() {
    if (this.leaderSvg) {
      this.leaderSvg.innerHTML = '';
    }
  }

  clearMarkers(arr) {
    for (const item of arr) {
      const mk = item?.marker || item;
      mk?.remove?.();
    }
    arr.length = 0;
  }

  resize() {
    if (this.map) this.map.resize();
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
