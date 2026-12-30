// Interactive 2D Schematic Floor Plan Editor Canvas
// Operates in building-local meters (x right, y up) with snap-to-grid,
// tracing image calibration, room/wall/workstation editing, undo, and
// drag-and-drop placement of unassigned NinjaOne hostnames.

export class FloorEditorController {
  constructor(canvas, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cb = callbacks;

    this.building = null;
    this.floor = null;
    this.tool = 'select'; // select | room | wall | desk | gear
    this.snapMeters = 0.5;
    this.selected = null; // { type: 'station'|'room'|'wall', id }

    this.scale = 22;
    this.panX = 0;
    this.panY = 0;

    this.isPanning = false;
    this.spaceDown = false;
    this.panStart = null;
    this.dragState = null;
    this.wallDraftStart = null;
    this.mouseWorld = { x: 0, y: 0 };

    this.loadedImageUrl = '';
    this.loadedImageEl = null;
    this.undoStack = [];

    this.bindEvents();
  }

  ensureFloorArrays() {
    if (!this.floor) return;
    if (!Array.isArray(this.floor.rooms)) this.floor.rooms = [];
    if (!Array.isArray(this.floor.walls)) this.floor.walls = [];
    if (!Array.isArray(this.floor.stations)) this.floor.stations = [];
  }

  isStationVisible(st) {
    return this.cb.resolveStation(st)?.status !== 'Stale';
  }

  setContext(building, floor, selected) {
    const changedFloor = this.floor?.id !== floor?.id || this.building?.id !== building?.id;
    this.building = building;
    this.floor = floor;
    this.ensureFloorArrays();
    if (selected !== undefined) this.selected = selected;
    if (changedFloor) {
      this.undoStack = [];
      this.wallDraftStart = null;
      this.dragState = null;
      this.syncTracingImage();
      this.fitToBuilding();
    } else {
      this.syncTracingImage();
      this.draw();
    }
  }

  setTool(tool) {
    this.tool = tool;
    this.wallDraftStart = null;
    this.dragState = null;
    this.updateCursor();
    this.draw();
  }

  setSnap(meters) {
    this.snapMeters = Number(meters) || 0;
  }

  setSelected(sel) {
    this.selected = sel;
    this.draw();
  }

  syncTracingImage() {
    const url = this.floor?.tracingImage?.url || '';
    if (url === this.loadedImageUrl) return;
    this.loadedImageUrl = url;
    this.loadedImageEl = null;
    if (!url) return;
    const img = new Image();
    img.onload = () => {
      if (this.loadedImageUrl === url) {
        this.loadedImageEl = img;
        this.draw();
      }
    };
    img.src = url;
  }

  pushUndo() {
    if (!this.floor) return;
    this.undoStack.push(JSON.stringify({
      rooms: this.floor.rooms,
      walls: this.floor.walls,
      stations: this.floor.stations
    }));
    if (this.undoStack.length > 35) this.undoStack.shift();
  }

  undo() {
    if (!this.floor || !this.undoStack.length) return false;
    const snap = JSON.parse(this.undoStack.pop());
    this.floor.rooms = snap.rooms;
    this.floor.walls = snap.walls;
    this.floor.stations = snap.stations;
    this.selected = null;
    this.cb.onSelectionChange(null);
    this.cb.onMutate('Undid last floor plan edit');
    this.draw();
    return true;
  }

  deleteSelected() {
    if (!this.floor || !this.selected) return false;
    this.ensureFloorArrays();
    this.pushUndo();
    const { type, id } = this.selected;
    if (type === 'station') {
      this.floor.stations = (this.floor.stations || []).filter(s => s.id !== id);
    } else if (type === 'room') {
      this.floor.rooms = (this.floor.rooms || []).filter(r => r.id !== id);
    } else if (type === 'wall') {
      this.floor.walls = (this.floor.walls || []).filter(w => w.id !== id);
    }
    this.selected = null;
    this.cb.onSelectionChange(null);
    this.cb.onMutate('Deleted selected item');
    this.draw();
    return true;
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  fitToBuilding() {
    if (!this.building) return;
    const rect = this.canvas.parentElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pad = 68;
    const w = Math.max(10, this.building.widthMeters || 30);
    const d = Math.max(10, this.building.depthMeters || 20);
    this.scale = Math.max(8, Math.min(55, Math.min((rect.width - pad * 2) / w, (rect.height - pad * 2) / d)));
    this.panX = 0;
    this.panY = 0;
    this.draw();
  }

  zoomBy(factor) {
    this.scale = Math.max(6, Math.min(110, this.scale * factor));
    this.draw();
  }

  worldToScreen(wx, wy) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: rect.width / 2 + this.panX + wx * this.scale,
      y: rect.height / 2 + this.panY - wy * this.scale
    };
  }

  screenToWorld(sx, sy) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: (sx - rect.width / 2 - this.panX) / this.scale,
      y: -(sy - rect.height / 2 - this.panY) / this.scale
    };
  }

  snap(val) {
    if (!this.snapMeters) return Math.round(val * 100) / 100;
    return Math.round(val / this.snapMeters) * this.snapMeters;
  }

  updateCursor() {
    if (this.isPanning || this.spaceDown) {
      this.canvas.style.cursor = this.isPanning ? 'grabbing' : 'grab';
    } else if (this.tool === 'select') {
      this.canvas.style.cursor = 'default';
    } else {
      this.canvas.style.cursor = 'crosshair';
    }
  }

  bindEvents() {
    const c = this.canvas;
    const wrap = c.parentElement;

    window.addEventListener('resize', () => this.resize());
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this.resize());
      this._resizeObserver.observe(wrap);
    }

    window.addEventListener('keydown', (e) => {
      if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      if (!wrap.offsetParent) return;

      if (e.code === 'Space') {
        this.spaceDown = true;
        this.updateCursor();
      } else if (e.key === 'Escape') {
        this.wallDraftStart = null;
        this.dragState = null;
        this.draw();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        this.undo();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (this.selected) {
          e.preventDefault();
          this.deleteSelected();
        }
      } else if (e.key.toLowerCase() === 'v') this.cb.onShortcutTool('select');
      else if (e.key.toLowerCase() === 'r') this.cb.onShortcutTool('room');
      else if (e.key.toLowerCase() === 'w') this.cb.onShortcutTool('wall');
      else if (e.key.toLowerCase() === 'd') this.cb.onShortcutTool('desk');
      else if (e.key.toLowerCase() === 'p') this.cb.onShortcutTool('gear');
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        this.spaceDown = false;
        this.updateCursor();
      }
    });

    c.addEventListener('contextmenu', (e) => e.preventDefault());

    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const before = this.screenToWorld(mx, my);
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      this.scale = Math.max(6, Math.min(110, this.scale * factor));
      const after = this.worldToScreen(before.x, before.y);
      this.panX += mx - after.x;
      this.panY += my - after.y;
      this.draw();
    }, { passive: false });

    c.addEventListener('mousedown', (e) => this.onMouseDown(e));
    window.addEventListener('mousemove', (e) => this.onMouseMove(e));
    window.addEventListener('mouseup', () => this.onMouseUp());

    // Drag-and-drop unassigned NinjaOne devices from left sidebar onto the floor plan
    wrap.addEventListener('dragover', (e) => {
      e.preventDefault();
      wrap.classList.add('drag-over');
    });
    wrap.addEventListener('dragleave', () => {
      wrap.classList.remove('drag-over');
    });
    wrap.addEventListener('drop', (e) => {
      e.preventDefault();
      wrap.classList.remove('drag-over');
      const hostname = e.dataTransfer.getData('text/x-hostname') || e.dataTransfer.getData('text/plain');
      if (!hostname || !this.floor) return;

      const rect = c.getBoundingClientRect();
      const pt = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      this.handleDropHostname(hostname, pt.x, pt.y);
    });
  }

  handleDropHostname(hostname, wx, wy) {
    if (!this.floor) return;
    this.ensureFloorArrays();
    this.pushUndo();
    let nearest = null;
    let bestD = 1.6;
    for (const st of this.floor.stations) {
      if (!this.isStationVisible(st)) continue;
      const d = Math.hypot(st.x - wx, st.y - wy);
      if (d < bestD) {
        bestD = d;
        nearest = st;
      }
    }

    if (nearest) {
      nearest.hostname = hostname;
      this.selected = { type: 'station', id: nearest.id };
      this.cb.onSelectionChange(this.selected);
      this.cb.onMutate(`Assigned ${hostname} to ${nearest.label}`);
      this.draw();
      return;
    }

    const newSt = {
      id: 'st-' + Math.random().toString(36).slice(2, 9),
      label: hostname,
      kind: 'workstation',
      x: this.snap(wx),
      y: this.snap(wy),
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
    this.floor.stations.push(newSt);
    this.selected = { type: 'station', id: newSt.id };
    this.cb.onSelectionChange(this.selected);
    this.cb.onMutate(`Placed ${hostname} on floor plan`);
    this.draw();
  }

  onMouseDown(e) {
    if (!this.floor) return;
    this.ensureFloorArrays();
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const w = this.screenToWorld(sx, sy);
    this.mouseWorld = w;

    if (e.button === 1 || e.button === 2 || this.spaceDown) {
      this.isPanning = true;
      this.panStart = { x: e.clientX, y: e.clientY, panX: this.panX, panY: this.panY };
      this.updateCursor();
      return;
    }

    if (e.button !== 0) return;

    if (this.tool === 'select') {
      const hit = this.hitTest(w.x, w.y);
      this.selected = hit ? { type: hit.type, id: hit.id } : null;
      this.cb.onSelectionChange(this.selected);

      if (hit) {
        this.pushUndo();
        this.dragState = {
          kind: hit.handle ? hit.handle : 'move-' + hit.type,
          id: hit.id,
          startW: { ...w },
          orig: JSON.parse(JSON.stringify(hit.item)),
          moved: false
        };
      }
      this.draw();
      return;
    }

    if (this.tool === 'desk' || this.tool === 'gear') {
      this.pushUndo();
      const isDesk = this.tool === 'desk';
      const count = (this.floor.stations || []).length + 1;
      const st = {
        id: 'st-' + Math.random().toString(36).slice(2, 9),
        label: isDesk ? `Workstation ${count}` : `Shared Printer ${count}`,
        kind: isDesk ? 'workstation' : 'printer',
        x: this.snap(w.x),
        y: this.snap(w.y),
        rotationDeg: 0,
        hostname: '',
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
      this.floor.stations.push(st);
      this.selected = { type: 'station', id: st.id };
      this.cb.onSelectionChange(this.selected);
      this.cb.onMutate(`Added ${st.label}`);
      this.draw();
      return;
    }

    if (this.tool === 'wall') {
      const sxw = this.snap(w.x);
      const syw = this.snap(w.y);
      if (!this.wallDraftStart) {
        this.wallDraftStart = { x: sxw, y: syw };
      } else {
        const end = this.applyOrtho(this.wallDraftStart, { x: sxw, y: syw }, e.shiftKey);
        if (Math.hypot(end.x - this.wallDraftStart.x, end.y - this.wallDraftStart.y) >= 0.25) {
          this.pushUndo();
          const wall = {
            id: 'w-' + Math.random().toString(36).slice(2, 9),
            x1: this.wallDraftStart.x,
            y1: this.wallDraftStart.y,
            x2: end.x,
            y2: end.y,
            thickness: 0.18,
            height: 2.5,
            kind: 'interior'
          };
          this.floor.walls.push(wall);
          this.selected = { type: 'wall', id: wall.id };
          this.cb.onSelectionChange(this.selected);
          this.cb.onMutate('Added wall');
        }
        this.wallDraftStart = null;
      }
      this.draw();
      return;
    }

    if (this.tool === 'room') {
      this.dragState = {
        kind: 'draw-room',
        x1: this.snap(w.x),
        y1: this.snap(w.y),
        x2: this.snap(w.x),
        y2: this.snap(w.y)
      };
      this.draw();
    }
  }

  onMouseMove(e) {
    if (!this.floor) return;
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    if (this.isPanning && this.panStart) {
      this.panX = this.panStart.panX + (e.clientX - this.panStart.x);
      this.panY = this.panStart.panY + (e.clientY - this.panStart.y);
      this.draw();
      return;
    }

    const w = this.screenToWorld(sx, sy);
    this.mouseWorld = w;

    if (!this.dragState) {
      if (this.wallDraftStart) this.draw();
      return;
    }

    const ds = this.dragState;

    if (ds.kind === 'draw-room') {
      ds.x2 = this.snap(w.x);
      ds.y2 = this.snap(w.y);
      this.draw();
      return;
    }

    const dx = w.x - ds.startW.x;
    const dy = w.y - ds.startW.y;
    const wasMoved = ds.moved;
    if (Math.hypot(dx, dy) > 0.08) ds.moved = true;

    if (ds.kind === 'move-station') {
      const st = this.floor.stations.find(s => s.id === ds.id);
      if (st) {
        st.x = this.snap(ds.orig.x + dx);
        st.y = this.snap(ds.orig.y + dy);
        if (st.x !== ds.orig.x || st.y !== ds.orig.y) ds.moved = true;
      }
    } else if (ds.kind === 'move-wall') {
      const wl = this.floor.walls.find(x => x.id === ds.id);
      if (wl) {
        const sdx = this.snap(dx);
        const sdy = this.snap(dy);
        wl.x1 = ds.orig.x1 + sdx;
        wl.y1 = ds.orig.y1 + sdy;
        wl.x2 = ds.orig.x2 + sdx;
        wl.y2 = ds.orig.y2 + sdy;
        if (wl.x1 !== ds.orig.x1 || wl.y1 !== ds.orig.y1 || wl.x2 !== ds.orig.x2 || wl.y2 !== ds.orig.y2) ds.moved = true;
      }
    } else if (ds.kind === 'wall-p1' || ds.kind === 'wall-p2') {
      const wl = this.floor.walls.find(x => x.id === ds.id);
      if (wl) {
        const anchor = ds.kind === 'wall-p1' ? { x: wl.x2, y: wl.y2 } : { x: wl.x1, y: wl.y1 };
        const p = this.applyOrtho(anchor, { x: this.snap(w.x), y: this.snap(w.y) }, e.shiftKey);
        if (ds.kind === 'wall-p1') { wl.x1 = p.x; wl.y1 = p.y; }
        else { wl.x2 = p.x; wl.y2 = p.y; }
        if (wl.x1 !== ds.orig.x1 || wl.y1 !== ds.orig.y1 || wl.x2 !== ds.orig.x2 || wl.y2 !== ds.orig.y2) ds.moved = true;
      }
    } else if (ds.kind === 'move-room') {
      const rm = this.floor.rooms.find(r => r.id === ds.id);
      if (rm) {
        const sdx = this.snap(dx);
        const sdy = this.snap(dy);
        rm.points = ds.orig.points.map(([px, py]) => [px + sdx, py + sdy]);
        if (sdx !== 0 || sdy !== 0) ds.moved = true;
      }
    } else if (ds.kind.startsWith('room-pt-')) {
      const idx = parseInt(ds.kind.slice(8), 10);
      const rm = this.floor.rooms.find(r => r.id === ds.id);
      if (rm && rm.points[idx]) {
        const nx = this.snap(w.x);
        const ny = this.snap(w.y);
        rm.points[idx] = [nx, ny];
        if (nx !== ds.orig.points[idx]?.[0] || ny !== ds.orig.points[idx]?.[1]) ds.moved = true;
      }
    }

    if (!wasMoved && ds.moved) {
      this.cb.onDirty?.();
    }

    this.draw();
  }

  onMouseUp() {
    if (this.isPanning) {
      this.isPanning = false;
      this.panStart = null;
      this.updateCursor();
      return;
    }

    if (!this.dragState || !this.floor) return;
    this.ensureFloorArrays();
    const ds = this.dragState;
    this.dragState = null;

    if (ds.kind === 'draw-room') {
      const minX = Math.min(ds.x1, ds.x2);
      const maxX = Math.max(ds.x1, ds.x2);
      const minY = Math.min(ds.y1, ds.y2);
      const maxY = Math.max(ds.y1, ds.y2);
      if (maxX - minX >= 0.8 && maxY - minY >= 0.8) {
        this.pushUndo();
        const count = (this.floor.rooms || []).length + 1;
        const room = {
          id: 'rm-' + Math.random().toString(36).slice(2, 9),
          name: `Room ${count}`,
          roomNumber: `${this.floor.level}0${count}`,
          department: '',
          type: 'office',
          color: '#dbeafe',
          points: [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]]
        };
        this.floor.rooms.push(room);
        this.selected = { type: 'room', id: room.id };
        this.cb.onSelectionChange(this.selected);
        this.cb.onMutate(`Added ${room.name}`);
      }
      this.draw();
      return;
    }

    let currentItem = null;
    if (ds.kind === 'move-station') currentItem = this.floor.stations.find(s => s.id === ds.id);
    else if (ds.kind === 'move-wall' || ds.kind === 'wall-p1' || ds.kind === 'wall-p2') currentItem = this.floor.walls.find(x => x.id === ds.id);
    else if (ds.kind === 'move-room' || ds.kind.startsWith('room-pt-')) currentItem = this.floor.rooms.find(r => r.id === ds.id);

    const changed = currentItem ? JSON.stringify(currentItem) !== JSON.stringify(ds.orig) : ds.moved;
    if (changed) {
      this.cb.onMutate('Updated floor plan layout');
    } else {
      this.undoStack.pop();
    }
    this.draw();
  }

  applyOrtho(a, b, freeAngle) {
    if (freeAngle) return b;
    const dx = Math.abs(b.x - a.x);
    const dy = Math.abs(b.y - a.y);
    if (dx > dy * 3.5) return { x: b.x, y: a.y };
    if (dy > dx * 3.5) return { x: a.x, y: b.y };
    return b;
  }

  hitTest(wx, wy) {
    const tol = Math.max(0.45, 10 / this.scale);

    if (this.selected?.type === 'wall') {
      const wl = (this.floor.walls || []).find(w => w.id === this.selected.id);
      if (wl) {
        if (Math.hypot(wx - wl.x1, wy - wl.y1) < tol) return { type: 'wall', id: wl.id, item: wl, handle: 'wall-p1' };
        if (Math.hypot(wx - wl.x2, wy - wl.y2) < tol) return { type: 'wall', id: wl.id, item: wl, handle: 'wall-p2' };
      }
    }
    if (this.selected?.type === 'room') {
      const rm = (this.floor.rooms || []).find(r => r.id === this.selected.id);
      if (rm) {
        for (let i = 0; i < rm.points.length; i++) {
          const [px, py] = rm.points[i];
          if (Math.hypot(wx - px, wy - py) < tol) return { type: 'room', id: rm.id, item: rm, handle: `room-pt-${i}` };
        }
      }
    }

    for (const st of [...(this.floor.stations || [])].reverse()) {
      if (!this.isStationVisible(st)) continue;
      if (Math.hypot(wx - st.x, wy - st.y) < Math.max(0.9, 16 / this.scale)) {
        return { type: 'station', id: st.id, item: st };
      }
    }

    for (const wl of [...(this.floor.walls || [])].reverse()) {
      if (distToSegment(wx, wy, wl.x1, wl.y1, wl.x2, wl.y2) < Math.max(0.35, 7 / this.scale)) {
        return { type: 'wall', id: wl.id, item: wl };
      }
    }

    for (const rm of [...(this.floor.rooms || [])].reverse()) {
      if (pointInPoly(wx, wy, rm.points || [])) {
        return { type: 'room', id: rm.id, item: rm };
      }
    }

    return null;
  }

  draw() {
    const ctx = this.ctx;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(0, 0, rect.width, rect.height);

    if (!this.building || !this.floor) return;

    const hw = (this.building.widthMeters || 30) / 2;
    const hd = (this.building.depthMeters || 20) / 2;

    // 1. Blueprint Grid
    this.drawGrid(ctx, rect.width, rect.height);

    // 2. Building Footprint Plate
    const tl = this.worldToScreen(-hw, hd);
    const br = this.worldToScreen(hw, -hd);
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(15, 23, 42, 0.12)';
    ctx.shadowBlur = 18;
    ctx.fillRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
    ctx.restore();

    // 3. Optional Tracing Image Overlay
    const tr = this.floor.tracingImage;
    if (tr && tr.visible && this.loadedImageEl) {
      ctx.save();
      const center = this.worldToScreen(tr.offsetX || 0, tr.offsetY || 0);
      ctx.translate(center.x, center.y);
      ctx.rotate(((tr.rotationDeg || 0) * Math.PI) / 180);
      ctx.globalAlpha = tr.opacity ?? 0.45;
      const aspect = this.loadedImageEl.width / Math.max(1, this.loadedImageEl.height);
      const drawW = (this.building.widthMeters || 30) * this.scale * (tr.scale || 1);
      const drawH = drawW / aspect;
      ctx.drawImage(this.loadedImageEl, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();
    }

    // 4. Rooms
    for (const rm of this.floor.rooms || []) {
      if (!rm.points || rm.points.length < 3) continue;
      const isSel = this.selected?.type === 'room' && this.selected.id === rm.id;
      ctx.beginPath();
      rm.points.forEach(([px, py], i) => {
        const s = this.worldToScreen(px, py);
        if (i === 0) ctx.moveTo(s.x, s.y);
        else ctx.lineTo(s.x, s.y);
      });
      ctx.closePath();
      ctx.fillStyle = rm.color || '#dbeafe';
      ctx.globalAlpha = 0.72;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = isSel ? '#2563eb' : 'rgba(100,116,139,0.45)';
      ctx.lineWidth = isSel ? 2.5 : 1;
      ctx.stroke();

      let minX = Infinity, maxY = -Infinity;
      for (const [px, py] of rm.points) {
        if (px < minX) minX = px;
        if (py > maxY) maxY = py;
      }
      const tlPt = this.worldToScreen(minX, maxY);
      ctx.fillStyle = '#475569';
      ctx.font = '600 11px "Segoe UI", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const label = rm.roomNumber ? `${rm.roomNumber} · ${rm.name}` : rm.name;
      ctx.fillText(label, tlPt.x + 6, tlPt.y + 6);

      if (isSel) {
        for (const [px, py] of rm.points) {
          const sp = this.worldToScreen(px, py);
          ctx.fillStyle = '#2563eb';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // 5. Building Outer Border & Dimensions
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
    ctx.setLineDash([]);
    ctx.fillStyle = '#64748b';
    ctx.font = '600 11px "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(`${this.building.widthMeters}m wide`, (tl.x + br.x) / 2, tl.y - 10);
    ctx.save();
    ctx.translate(tl.x - 12, (tl.y + br.y) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(`${this.building.depthMeters}m deep`, 0, 0);
    ctx.restore();

    // 6. Walls
    for (const wl of this.floor.walls || []) {
      const p1 = this.worldToScreen(wl.x1, wl.y1);
      const p2 = this.worldToScreen(wl.x2, wl.y2);
      const isSel = this.selected?.type === 'wall' && this.selected.id === wl.id;
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = isSel ? '#2563eb' : (wl.kind === 'exterior' ? '#1e293b' : wl.kind === 'glass' ? '#0284c7' : '#475569');
      ctx.lineWidth = Math.max(3, (wl.thickness || 0.18) * this.scale);
      ctx.lineCap = 'round';
      ctx.stroke();

      if (isSel) {
        [p1, p2].forEach((pt) => {
          ctx.fillStyle = '#2563eb';
          ctx.strokeStyle = '#fff';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 5.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        });
      }
    }

    // 7. Workstations & Shared Gear (Stale >30d devices stay in their site's virtual Stale Annex)
    const labelMode = this.cb.getLabelMode ? this.cb.getLabelMode() : 'hostname';
    for (const st of this.floor.stations || []) {
      const resolved = this.cb.resolveStation(st);
      if (resolved?.status === 'Stale') continue;
      const p = this.worldToScreen(st.x, st.y);
      const isSel = this.selected?.type === 'station' && this.selected.id === st.id;
      const wPx = Math.max(22, 1.45 * this.scale);
      const hPx = Math.max(14, 0.85 * this.scale);

      const isGear = st.kind === 'printer' || st.kind === 'kiosk' || st.kind === 'av';
      const isExtIp = !isGear && !!resolved.isExternalPublicIp;
      const borderCol =
        isGear ? '#7c3aed' :
        resolved.status === 'Online' ? '#16a34a' :
        resolved.status === 'Offline' ? '#dc2626' :
        resolved.status === 'Stale' ? '#d97706' : '#64748b';

      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(((st.rotationDeg || 0) * Math.PI) / 180);
      if (isExtIp && !isSel) {
        ctx.shadowColor = 'rgba(192, 38, 211, 0.5)';
        ctx.shadowBlur = 7;
      }
      ctx.fillStyle = isSel ? '#dbeafe' : (isExtIp ? '#fdf4ff' : '#ffffff');
      ctx.strokeStyle = isSel ? '#2563eb' : (isExtIp ? '#c026d3' : borderCol);
      ctx.lineWidth = isSel ? 3 : (isExtIp ? 2.5 : 2);
      roundRect(ctx, -wPx / 2, -hPx / 2, wPx, hPx, 5);
      ctx.fill();
      ctx.stroke();
      ctx.shadowBlur = 0;

      // Status dot
      ctx.fillStyle = borderCol;
      ctx.beginPath();
      ctx.arc(-wPx / 2 + 6, 0, 3.2, 0, Math.PI * 2);
      ctx.fill();

      // Subtle disk warning pip on right corner if disk >= 90%
      const hasDiskWarn = resolved.ninjaDevice?.diskUsagePct >= 90;
      if (hasDiskWarn) {
        ctx.fillStyle = '#dc2626';
        ctx.beginPath();
        ctx.arc(wPx / 2 - 5, -hPx / 2 + 4, 2.8, 0, Math.PI * 2);
        ctx.fill();
      }
      // External public IP pip on bottom-right corner
      if (isExtIp) {
        ctx.fillStyle = '#c026d3';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(wPx / 2 - 5, hasDiskWarn ? hPx / 2 - 4 : hPx / 2 - 4, 3.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();

      // Crisp label underneath (Hostname or Username mode)
      let topLabel = '';
      let subLabel = '';
      if (labelMode === 'username') {
        topLabel = resolved.shortPinLabel || resolved.displayName || st.hostname || st.label || 'Desk';
        subLabel = st.hostname || '';
        ctx.font = '700 10.5px "Segoe UI", sans-serif';
      } else {
        topLabel = st.hostname || st.label || resolved.displayName || 'Desk';
        subLabel = resolved.shortPinLabel || resolved.displayName || '';
        ctx.font = '700 10.5px Consolas, "Segoe UI", monospace';
      }
      ctx.fillStyle = '#0f172a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(topLabel, p.x, p.y + hPx / 2 + 3);
      if (subLabel && subLabel.toLowerCase() !== topLabel.toLowerCase()) {
        ctx.fillStyle = '#64748b';
        ctx.font = labelMode === 'username'
          ? '500 9.5px Consolas, monospace'
          : '500 9.5px "Segoe UI", sans-serif';
        ctx.fillText(subLabel, p.x, p.y + hPx / 2 + 15);
      }
    }

    // 8. Active Draft Preview
    if (this.wallDraftStart) {
      const p1 = this.worldToScreen(this.wallDraftStart.x, this.wallDraftStart.y);
      const snappedEnd = this.applyOrtho(
        this.wallDraftStart,
        { x: this.snap(this.mouseWorld.x), y: this.snap(this.mouseWorld.y) },
        false
      );
      const p2 = this.worldToScreen(snappedEnd.x, snappedEnd.y);
      ctx.save();
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 4;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
      ctx.setLineDash([]);
      const len = Math.hypot(snappedEnd.x - this.wallDraftStart.x, snappedEnd.y - this.wallDraftStart.y);
      ctx.fillStyle = '#1d4ed8';
      ctx.font = '700 11px "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`${len.toFixed(1)}m`, (p1.x + p2.x) / 2, (p1.y + p2.y) / 2 - 8);
      ctx.restore();
    }

    if (this.dragState?.kind === 'draw-room') {
      const ds = this.dragState;
      const p1 = this.worldToScreen(Math.min(ds.x1, ds.x2), Math.max(ds.y1, ds.y2));
      const p2 = this.worldToScreen(Math.max(ds.x1, ds.x2), Math.min(ds.y1, ds.y2));
      ctx.save();
      ctx.fillStyle = 'rgba(37, 99, 235, 0.16)';
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.fillRect(p1.x, p1.y, p2.x - p1.x, p2.y - p1.y);
      ctx.strokeRect(p1.x, p1.y, p2.x - p1.x, p2.y - p1.y);
      ctx.restore();
    }
  }

  drawGrid(ctx, width, height) {
    const step = this.scale < 12 ? 5 : 1;
    const topLeft = this.screenToWorld(0, 0);
    const botRight = this.screenToWorld(width, height);
    const startX = Math.floor(topLeft.x / step) * step;
    const endX = Math.ceil(botRight.x / step) * step;
    const startY = Math.floor(botRight.y / step) * step;
    const endY = Math.ceil(topLeft.y / step) * step;

    ctx.save();
    for (let x = startX; x <= endX; x += step) {
      const sx = this.worldToScreen(x, 0).x;
      ctx.strokeStyle = x % 5 === 0 ? '#cbd5e1' : '#e2e8f0';
      ctx.lineWidth = x % 5 === 0 ? 1 : 0.6;
      ctx.beginPath();
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, height);
      ctx.stroke();
    }
    for (let y = startY; y <= endY; y += step) {
      const sy = this.worldToScreen(0, y).y;
      ctx.strokeStyle = y % 5 === 0 ? '#cbd5e1' : '#e2e8f0';
      ctx.lineWidth = y % 5 === 0 ? 1 : 0.6;
      ctx.beginPath();
      ctx.moveTo(0, sy);
      ctx.lineTo(width, sy);
      ctx.stroke();
    }
    ctx.restore();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1];
    const xj = pts[j][0], yj = pts[j][1];
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
