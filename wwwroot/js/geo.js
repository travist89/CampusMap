// Geographic projection helpers converting building-local meters (x, y)
// to WGS84 [lng, lat] and building 2.5D GeoJSON layers for MapLibre GL JS.

const METERS_PER_DEG_LAT = 111320;

export function localToLngLat(origin, bearingDeg, x, y) {
  const rad = ((bearingDeg || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const east = x * cos + y * sin;
  const north = -x * sin + y * cos;
  const mPerDegLng = METERS_PER_DEG_LAT * Math.cos((origin.lat * Math.PI) / 180);
  return [
    origin.lng + east / mPerDegLng,
    origin.lat + north / METERS_PER_DEG_LAT
  ];
}

export function lngLatToLocal(origin, bearingDeg, lng, lat) {
  const mPerDegLng = METERS_PER_DEG_LAT * Math.cos((origin.lat * Math.PI) / 180);
  const east = (lng - origin.lng) * mPerDegLng;
  const north = (lat - origin.lat) * METERS_PER_DEG_LAT;
  const rad = ((bearingDeg || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: east * cos - north * sin,
    y: east * sin + north * cos
  };
}

export function getBuildingFootprintLocal(building) {
  if (Array.isArray(building.footprintLocal) && building.footprintLocal.length >= 3) {
    return building.footprintLocal;
  }
  const hw = (building.widthMeters || 30) / 2;
  const hd = (building.depthMeters || 20) / 2;
  return [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd]
  ];
}

function closeRing(coords) {
  if (!coords.length) return coords;
  const first = coords[0];
  const last = coords[coords.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    return [...coords, first];
  }
  return coords;
}

export function localPolygonToGeoRing(building, localPts) {
  const projected = localPts.map(([x, y]) =>
    localToLngLat(building.origin, building.bearingDeg, x, y)
  );
  return closeRing(projected);
}

export function wallToGeoRing(building, wall) {
  const dx = wall.x2 - wall.x1;
  const dy = wall.y2 - wall.y1;
  const len = Math.hypot(dx, dy);
  if (len < 0.05) return null;
  const halfT = (wall.thickness || 0.18) / 2;
  const nx = (-dy / len) * halfT;
  const ny = (dx / len) * halfT;
  return localPolygonToGeoRing(building, [
    [wall.x1 + nx, wall.y1 + ny],
    [wall.x2 + nx, wall.y2 + ny],
    [wall.x2 - nx, wall.y2 - ny],
    [wall.x1 - nx, wall.y1 - ny]
  ]);
}

export function boxAtLocalToGeoRing(building, cx, cy, w, d, rotDeg = 0) {
  const hw = w / 2;
  const hd = d / 2;
  const rad = ((rotDeg || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners = [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd]
  ].map(([lx, ly]) => [cx + lx * cos - ly * sin, cy + lx * sin + ly * cos]);
  return localPolygonToGeoRing(building, corners);
}

export function polygonCentroidLocal(pts) {
  if (!pts || !pts.length) return [0, 0];
  let sx = 0, sy = 0;
  for (const [x, y] of pts) {
    sx += x;
    sy += y;
  }
  return [sx / pts.length, sy / pts.length];
}

export function buildBuildingsShellGeoJson(buildingsOrCampus, focusedBuildingId) {
  const list = Array.isArray(buildingsOrCampus)
    ? buildingsOrCampus
    : (buildingsOrCampus?.buildings || []);
  const features = [];
  for (const b of list) {
    const ring = localPolygonToGeoRing(b, getBuildingFootprintLocal(b));
    const storyCount = Math.max(1, (b.floors || []).length);
    const isVirtualStaleAnnex = !!b.isVirtualStaleAnnex;
    const isVirtualUnplacedAnnex = !!b.isVirtualUnplacedAnnex;
    const isVirtualAnnex = !!b.isVirtualAnnex || isVirtualStaleAnnex || isVirtualUnplacedAnnex;
    const totalHeight = isVirtualAnnex ? 2.6 : storyCount * (b.floorHeightMeters || 3.8);
    const isFocused = b.id === focusedBuildingId;

    features.push({
      type: 'Feature',
      properties: {
        id: b.id,
        name: b.name,
        code: b.code,
        color: b.color || '#2563eb',
        height: isFocused ? 0.12 : totalHeight,
        base: 0,
        isFocused,
        isVirtualAnnex,
        isVirtualStaleAnnex,
        isVirtualUnplacedAnnex
      },
      geometry: {
        type: 'Polygon',
        coordinates: [ring]
      }
    });
  }
  return { type: 'FeatureCollection', features };
}

export function buildInteriorGeoJson(building, activeFloorId, stackMode, resolveStationFn, options = {}) {
  const floorPlates = [];
  const rooms = [];
  const roomLabels = [];
  const walls = [];
  const blocks3d = [];

  if (!building) {
    return {
      floorPlates: fc([]),
      rooms: fc([]),
      roomLabels: fc([]),
      walls: fc([]),
      blocks3d: fc([])
    };
  }

  const sortedFloors = [...(building.floors || [])].sort((a, b) => a.level - b.level);
  const floorsToRender = stackMode
    ? sortedFloors
    : sortedFloors.filter(f => f.id === activeFloorId);

  const footprintRing = localPolygonToGeoRing(building, getBuildingFootprintLocal(building));
  const isStaleAnnex = !!building.isVirtualStaleAnnex;
  const isUnplacedAnnex = !!building.isVirtualUnplacedAnnex;
  const filterStation = typeof options?.filterStation === 'function' ? options.filterStation : null;
  const extIpOnly = !!options?.extIpOnly;

  floorsToRender.forEach((floor, idx) => {
    const isActive = floor.id === activeFloorId;
    const baseElev = stackMode ? idx * 5.6 : 0;
    const slabTop = baseElev + 0.18;

    floorPlates.push({
      type: 'Feature',
      properties: {
        floorId: floor.id,
        shortLabel: floor.shortLabel || `L${floor.level}`,
        base: baseElev,
        height: slabTop,
        color: isActive ? (isStaleAnnex ? '#fffbeb' : isUnplacedAnnex ? '#f0f9ff' : '#f8fafc') : '#cbd5e1',
        opacity: isActive ? 0.96 : 0.72
      },
      geometry: { type: 'Polygon', coordinates: [footprintRing] }
    });

    for (const r of floor.rooms || []) {
      if (!r.points || r.points.length < 3) continue;
      const ring = localPolygonToGeoRing(building, r.points);
      rooms.push({
        type: 'Feature',
        properties: {
          id: r.id,
          floorId: floor.id,
          name: r.name,
          roomNumber: r.roomNumber || '',
          department: r.department || '',
          color: r.color || '#dbeafe',
          base: slabTop,
          height: slabTop + 0.08,
          isActive
        },
        geometry: { type: 'Polygon', coordinates: [ring] }
      });

      if (!stackMode || isActive) {
        const [cx, cy] = polygonCentroidLocal(r.points);
        roomLabels.push({
          type: 'Feature',
          properties: {
            id: r.id,
            label: r.roomNumber ? `${r.roomNumber} · ${r.name}` : r.name
          },
          geometry: {
            type: 'Point',
            coordinates: localToLngLat(building.origin, building.bearingDeg, cx, cy)
          }
        });
      }
    }

    for (const w of floor.walls || []) {
      const ring = wallToGeoRing(building, w);
      if (!ring) continue;
      const wallH = w.kind === 'half' ? 1.2 : (w.height || 2.4);
      const wallColor =
        w.kind === 'exterior' ? '#334155' :
        w.kind === 'glass' ? '#38bdf8' : '#64748b';
      walls.push({
        type: 'Feature',
        properties: {
          id: w.id,
          floorId: floor.id,
          color: wallColor,
          base: slabTop + 0.08,
          height: slabTop + 0.08 + (stackMode ? Math.min(wallH, 2.2) : wallH)
        },
        geometry: { type: 'Polygon', coordinates: [ring] }
      });
    }

    // Lightweight 2.5D extruded blocks for workstations
    for (const st of floor.stations || []) {
      const resolved = resolveStationFn ? resolveStationFn(st) : null;
      if (filterStation && !filterStation(st, resolved)) continue;
      const isGear = st.kind === 'printer' || st.kind === 'kiosk' || st.kind === 'av';
      const isExtIp = !isGear && !!resolved?.isExternalPublicIp;
      const color =
        extIpOnly && !isExtIp ? '#cbd5e1' :
        isExtIp ? '#c026d3' :
        isGear ? '#7c3aed' :
        resolved?.status === 'Offline' ? '#dc2626' :
        resolved?.alertCount > 0 ? '#ea580c' :
        resolved?.status === 'Online' ? '#16a34a' :
        resolved?.status === 'Stale' ? '#d97706' : '#64748b';

      const ring = boxAtLocalToGeoRing(building, st.x, st.y, 1.5, 0.85, st.rotationDeg || 0);
      blocks3d.push({
        type: 'Feature',
        properties: {
          id: st.id,
          entityType: 'station',
          floorId: floor.id,
          color,
          base: slabTop + 0.08,
          height: slabTop + 0.08 + 0.85
        },
        geometry: { type: 'Polygon', coordinates: [ring] }
      });
    }
  });

  return {
    floorPlates: fc(floorPlates),
    rooms: fc(rooms),
    roomLabels: fc(roomLabels),
    walls: fc(walls),
    blocks3d: fc(blocks3d)
  };
}

function fc(features) {
  return { type: 'FeatureCollection', features };
}
