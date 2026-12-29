# CampusMap — Interactive 2.5D Workstation & User Map

A lightweight, self-hosted internal web application for visually mapping organizational buildings, multi-story floor plans, workstations, desk accessories, and users—powered by **NinjaOne** device reports (`Last Login`, hardware specs, IPv4/MAC, disk usage, online/stale status) and **Active Directory** user profiles.

No CAD blueprints or 3D building scans required: place buildings directly on satellite imagery, sketch walls and rooms in the built-in 2D Floor Plan Editor (with optional reference image tracing), and view everything in interactive 2.5D.

---

## Features

- **2.5D Satellite Campus Map (MapLibre GL JS):** Zoom from campus view straight into multi-story buildings with extruded walls, color-coded rooms, clickable workstation pins, a **Hostnames / Usernames** label toggle (persisted in `localStorage`), virtual **Stale (>30d Offline)** annex boxes per site, and an exploded **2.5D Stack** multi-floor view.
- **Built-In Floor Plan Editor:** Draw rooms and snapped walls, drag workstations into place, upload a hallway fire-exit map or sketch as a **Tracing Overlay**, drag unassigned NinjaOne devices straight onto desks, and monitor a live **Saved ✓ / Saving... / ● Unsaved** indicator backed by serialized auto-save.
- **NinjaOne Integration (CSV & Live API v2):** Imports NinjaOne device exports (auto-matching `Location` tags to buildings) or runs live via **NinjaOne REST API v2** (read-only `monitoring` scope) with built-in background polling, real-time **Server-Sent Events (SSE)** map updates, automatic location discovery, active alerts on map pins, C: disk usage bars, reboot/maintenance badges, and one-click **Open in NinjaOne** links.
- **Active Directory Integration:** Includes a zero-dependency PowerShell script (`scripts/Export-ADUsers.ps1` using RSAT or native Windows ADSI) to resolve logged-in usernames to full Name, Title, Department, Email, Phone/Ext, and Manager.
- **Zero Build Toolchain:** Self-hosted ASP.NET Core (`.NET 10`) backend with zero external NuGet packages and modular ES6 frontend.

---

## Security & Data Privacy

All organization-specific runtime data is stored in `data/` and **excluded from Git via `.gitignore`**:
- `data/campus.json` (buildings, walls, rooms, and workstation placements)
- `data/ninja-devices.json` & `data/imports/` (NinjaOne exports, IPs, MACs, serials, hostnames)
- `data/ad-users.json` (Active Directory employee directory)
- `data/ninja-config.json` (NinjaOne OAuth Client ID & Secret)
- `data/uploads/` (floor plan tracing images)

Never force-add files inside `data/` or commit exported CSVs/backups to a public repository.

---

## Quick Start

**Requirements:** [.NET 10 SDK](https://dotnet.microsoft.com/) (or ASP.NET Core 10 runtime).

1. Double-click **`Start-CampusMap.bat`** (or run `dotnet run --project CampusMap.csproj`).
2. Open **`http://localhost:5150`** in your browser.
3. To share on your internal LAN, run:
   ```bat
   Start-CampusMap.bat LAN
   ```

---

## Live NinjaOne API v2 Setup (Read-Only)

CampusMap polls NinjaOne over outbound HTTPS (no inbound firewall ports required) and pushes live updates to every open browser tab via SSE (`/api/events`).

1. **Create a Read-Only API App in NinjaOne:**
   - Go to **Administration → Apps → API → Client App IDs → Add**.
   - Select **API Services (machine-to-machine)**.
   - Name it `CampusMap Live Sync`.
   - Under **Scopes**, check **Monitoring** only (read-only).
   - Under **Allowed Grant Types**, check **Client Credentials**.
   - Save and copy the **Client ID** and **Client Secret** (the secret is shown only once).
2. **Connect in CampusMap:**
   - Click the status pill in the top bar (or **Import & Sync → 3. NinjaOne API v2**).
   - Pick your NinjaOne **Region** (`app.ninjarmm.com`, `us2.ninjarmm.com`, `ca.ninjarmm.com`, `eu.ninjarmm.com`, `oc.ninjarmm.com`, `jp.ninjarmm.com`, `fed.ninjarmm.com`, or Custom URL).
   - Paste your **Client ID** and **Client Secret**, click **Test Connection** to verify and view your NinjaOne Location names.
   - Choose an **Auto-Sync Interval** (recommended: **Every 5 minutes**), click **Save API Settings**, then **Sync Now**.

> **Security note:** If you change the NinjaOne Instance URL to a different host without re-entering a Client Secret, CampusMap automatically clears the previously stored secret so credentials are never sent to another host.

---

## Setup Workflow

1. **Place & Align Your Buildings:**
   - Click a building → **⚙** → set your **Organization/Building Name**, **Address** (click **Locate** to snap to exact satellite coordinates), and **NinjaOne Location** tag (autocomplete lists discovered NinjaOne locations).
   - Click **Align Roof** to drag/resize/rotate the footprint right onto the satellite roof.
2. **Sync NinjaOne Devices:**
   - Configure live **NinjaOne API v2** (recommended, see above) or drop a CSV export under **Import & Sync → 1. NinjaOne CSV**.
   - Agent devices whose `Location` matches a building are staged inside that building ready to drag into place; mobile devices and unmatched assets appear in **Unassigned**.
3. **Sync Active Directory Users:**
   - Run on any domain-joined Windows PC:
     ```powershell
     .\scripts\Export-ADUsers.ps1 -PushUrl "http://localhost:5150/api/import/ad?mode=replace"
     ```
4. **Draw Real Walls & Drag Desks into Place:**
   - Open **Floor Plan Editor**, trace rooms/walls (optionally over a reference image), drag workstations to their desks, and use **Building & Floor (quick move)** in the Inspector to move desks across floors.

---

## Deploying to IIS (Preserving `data/`)

Use `deploy.ps1` to publish code updates safely to an IIS folder without overwriting `data/campus.json`, NinjaOne configs, AD records, or uploaded tracing images. It drops `app_offline.htm` while mirroring files with `robocopy /MIR /XD data /XF app_offline.htm` and always removes `app_offline.htm` afterward.

```powershell
# Preview changes without modifying the server
.\deploy.ps1 -TargetPath "\\iis-server\c$\inetpub\CampusMap" -WhatIfDeploy

# Deploy, stop/restart the IIS App Pool cleanly via WinRM, and verify health
.\deploy.ps1 -TargetPath "\\iis-server\c$\inetpub\CampusMap\app" -IisServer "iis-server" -AppPoolName "CampusMap" -HealthUrl "http://iis-server:8081/api/health"
```

You can also set `$env:CAMPUSMAP_DEPLOY_PATH`, `$env:CAMPUSMAP_HEALTH_URL`, `$env:CAMPUSMAP_IIS_SERVER`, and `$env:CAMPUSMAP_APP_POOL` (or keep a gitignored `deploy.local.ps1` wrapper) so no server names or internal paths ever enter Git history.
