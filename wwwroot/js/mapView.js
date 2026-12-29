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
    this.aligningBuildingId = null;
    this.placingNewBuilding = false;

    this.buildingMarkers = [];
    this.interiorMarkers = [];
    this.alignHandleMarker = null;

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
      this.ensureLayers();
      this.wireMapInteractions();
      if (this.lastBuildings.length) {
        this.render(this.lastBuildings, this.focusedBuildingId, this.activeFloorId, this.selectedEntityId);
      }
    });
  }

  set3D(enabled) {
    this.is3D = enabled;
    if (!this.map) return;
    this.map.easeTo({ pitch: enabled ? 52 : 0, duration: 450 });
  }

  setStackMode(enabled) {
    this.stackMode = enabled;
    if (this.lastBuildings.length) {
      this.render(this.lastBuildings, this.focusedBuildingId, this.activeFloorId, this.selectedEntityId);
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
        'line-color': ['case', ['get', 'isFocused'], '#38bdf8', ['get', 'isVirtualStaleAnnex'], '#fbbf24', '#ffffff'],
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

    // Automatic zoom-in / zoom-out building focus
    m.on('moveend', () => {
      if (!this.lastBuildings.length || this.placingNewBuilding || this.aligningBuildingId) return;
      const z = m.getZoom();
      if (z >= 18.6 && !this.focusedBuildingId) {
        const c = m.getCenter();
        let nearest = null;
        let bestDist = Infinity;
        for (const b of this.lastBuildings) {
          if (b.isVirtualStaleAnnex) continue;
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

  render(buildingsOrCampus, focusedBuildingId, activeFloorId, selectedEntityId) {
    const buildings = Array.isArray(buildingsOrCampus)
      ? buildingsOrCampus
      : (buildingsOrCampus?.buildings || []);
    this.lastBuildings = buildings;
    this.focusedBuildingId = focusedBuildingId;
    this.activeFloorId = activeFloorId;
    this.selectedEntityId = selectedEntityId;

    if (!this.map || !this.ready) return;

    this.map.getSource('buildings-shell').setData(
      buildBuildingsShellGeoJson(buildings, focusedBuildingId)
    );

    // Building Pins (for unfocused buildings & virtual stale annexes)
    this.clearMarkers(this.buildingMarkers);
    for (const b of buildings) {
      if (b.id === focusedBuildingId) continue;
      const el = document.createElement('div');
      if (b.isVirtualStaleAnnex) {
        const deskCount = (b.floors || []).reduce((sum, f) => sum + (f.stations || []).length, 0);
        el.className = 'bldg-pin bldg-pin-stale';
        el.innerHTML = `<span class="color-dot" style="background:#f59e0b"></span><span>Stale (&gt;30d)</span><span class="bldg-pin-sub">${deskCount}</span>`;
        el.title = `${b.name} — ${deskCount} workstation(s) offline >30 days`;
      } else {
        el.className = 'bldg-pin';
        const floorsCount = (b.floors || []).length;
        const deskCount = (b.floors || []).reduce((sum, f) => {
          return sum + (f.stations || []).filter(st => this.cb.resolveStation(st)?.status !== 'Stale').length;
        }, 0);
        el.innerHTML = `<span class="color-dot" style="background:${b.color || '#2563eb'}"></span><span>${escapeHtml(b.name)}</span><span class="bldg-pin-sub">${floorsCount}F · ${deskCount}</span>`;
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
    const interior = buildInteriorGeoJson(
      focusedBldg,
      activeFloorId,
      this.stackMode,
      (st) => this.cb.resolveStation(st),
      { filterStation: (st, resolved) => isStaleAnnex || resolved?.status !== 'Stale' }
    );

    this.map.getSource('interior-plates').setData(interior.floorPlates);
    this.map.getSource('interior-rooms').setData(interior.rooms);
    this.map.getSource('interior-room-labels').setData(interior.roomLabels);
    this.map.getSource('interior-walls').setData(interior.walls);
    this.map.getSource('interior-blocks').setData(interior.blocks3d);

    // Crisp Clickable HTML Markers for Active Floor
    this.clearMarkers(this.interiorMarkers);
    if (focusedBldg && !this.stackMode) {
      const floor = (focusedBldg.floors || []).find(f => f.id === activeFloorId);
      if (floor) {
        for (const st of floor.stations || []) {
          const resolved = this.cb.resolveStation(st);
          if (!isStaleAnnex && resolved.status === 'Stale') continue;
          const el = document.createElement('div');
          const isGear = st.kind === 'printer' || st.kind === 'kiosk' || st.kind === 'av';
          const statusClass =
            isGear ? 'pin-gear' :
            resolved.status === 'Online' ? 'pin-online' :
            resolved.status === 'Offline' ? 'pin-offline' :
            resolved.status === 'Stale' ? 'pin-stale' : 'pin-unlinked';

          const hasAlert = (resolved.alertCount || 0) > 0;
          el.className = `map-pin ${statusClass}` + (hasAlert ? ' has-alert' : '') + (selectedEntityId === st.id ? ' selected' : '');
          const shortText = this.cb.getStationMapLabel
            ? this.cb.getStationMapLabel(st, resolved)
            : (st.hostname || st.label || resolved.displayName);
          const alertBadge = hasAlert ? `<span class="pin-alert-badge" title="${resolved.alertCount} active NinjaOne alert(s)">!${resolved.alertCount}</span>` : '';
          el.innerHTML = `<span class="pin-dot"></span><span>${escapeHtml(shortText)}</span>${alertBadge}`;
          const tipParts = [
            st.hostname || st.label,
            resolved.displayName && resolved.displayName !== st.hostname ? resolved.displayName : '',
            resolved.ninjaDevice?.model,
            resolved.status,
            resolved.ninjaDevice?.lastContact ? `Last online: ${resolved.ninjaDevice.lastContact}` : '',
            resolved.needsReboot ? 'Needs Reboot' : '',
            resolved.maintenanceStatus ? `Maintenance: ${resolved.maintenanceStatus}` : '',
            hasAlert ? `${resolved.alertCount} alert(s): ${resolved.alerts.map(a => a.conditionName || a.subject || a.sourceType || a.message).filter(Boolean).slice(0, 2).join('; ')}` : ''
          ].filter(Boolean);
          el.title = tipParts.join(' · ');
          el.addEventListener('click', (ev) => {
            ev.stopPropagation();
            this.cb.onSelectStation(focusedBldg.id, floor.id, st.id);
          });

          const coord = localToLngLat(focusedBldg.origin, focusedBldg.bearingDeg, st.x, st.y);
          const marker = new window.maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat(coord)
            .addTo(this.map);
          this.interiorMarkers.push(marker);
        }
      }
    }
  }

  clearMarkers(arr) {
    for (const mk of arr) mk.remove();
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
