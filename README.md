# CampusMap — Interactive 2.5D Workstation & User Map

A lightweight, self-hosted internal web application for visually mapping organizational buildings, multi-story floor plans, workstations, desk accessories, and users—powered by **NinjaOne** device reports (`Last Login`, hardware specs, IPv4/MAC, disk usage, online/stale status) and **Active Directory** user profiles.

No CAD blueprints or 3D building scans required: place buildings directly on satellite imagery, sketch walls and rooms in the built-in 2D Floor Plan Editor (with optional reference image tracing), and view everything in interactive 2.5D.

---

## Features

- **2.5D Satellite Campus Map (MapLibre GL JS):** Zoom from campus view straight into multi-story buildings with extruded walls, color-coded rooms, clickable workstation pins, and an exploded **2.5D Stack** multi-floor view.
- **Built-In Floor Plan Editor:** Draw rooms and snapped walls, drag workstations into place, upload a hallway fire-exit map or sketch as a **Tracing Overlay**, and drag unassigned NinjaOne devices straight onto desks.
- **NinjaOne Integration (CSV & Live API v2):** Imports NinjaOne device exports (auto-matching `Location` tags to buildings) or syncs live via NinjaOne REST API v2 OAuth2. Automatically infers Online/Offline/Stale status and parses C: disk usage alerts.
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

## Setup Workflow

1. **Place & Align Your Buildings:**
   - Click a building → **⚙** → set your **Organization/Building Name**, **Address** (click **Locate** to snap to exact satellite coordinates), and **NinjaOne Location** tag (so imported devices auto-match).
   - Click **Align Roof** to drag/resize/rotate the footprint right onto the satellite roof.
2. **Import NinjaOne Devices:**
   - Open **Import & Sync → 1. NinjaOne CSV** and drop your NinjaOne Devices CSV export (or configure live **NinjaOne API v2** under Tab 3).
   - Devices whose `Location` matches a building are staged inside that building ready to drag into place; remaining devices appear in **Unassigned**.
3. **Sync Active Directory Users:**
   - Run on any domain-joined Windows PC:
     ```powershell
     .\scripts\Export-ADUsers.ps1 -PushUrl "http://localhost:5150/api/import/ad?mode=replace"
     ```
4. **Draw Real Walls & Drag Desks into Place:**
   - Open **Floor Plan Editor**, trace rooms/walls (optionally over a reference image), drag workstations to their desks, and use **Building & Floor (quick move)** in the Inspector to move desks across floors.
