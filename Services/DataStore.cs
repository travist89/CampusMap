using System.Net;
using System.Text;
using System.Text.Json;
using CampusMap.Models;

namespace CampusMap.Services;

public class DataStore
{
    private readonly string _dataDir;
    private readonly string _uploadsDir;
    private readonly string _campusPath;
    private readonly string _ninjaPath;
    private readonly string _adPath;
    private readonly string _configPath;
    private readonly SemaphoreSlim _lock = new(1, 1);

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        WriteIndented = true
    };

    public string UploadsDir => _uploadsDir;

    public DataStore(string contentRoot)
    {
        _dataDir = Path.Combine(contentRoot, "data");
        _uploadsDir = Path.Combine(_dataDir, "uploads");
        _campusPath = Path.Combine(_dataDir, "campus.json");
        _ninjaPath = Path.Combine(_dataDir, "ninja-devices.json");
        _adPath = Path.Combine(_dataDir, "ad-users.json");
        _configPath = Path.Combine(_dataDir, "ninja-config.json");

        Directory.CreateDirectory(_dataDir);
        Directory.CreateDirectory(_uploadsDir);

        EnsureSeeded();
    }

    private void EnsureSeeded()
    {
        if (!File.Exists(_campusPath))
        {
            WriteJsonSync(_campusPath, CreateDefaultCampus());
        }
        if (!File.Exists(_ninjaPath))
        {
            WriteJsonSync(_ninjaPath, new List<NinjaDevice>());
        }
        if (!File.Exists(_adPath))
        {
            WriteJsonSync(_adPath, new List<AdUser>());
        }
        if (!File.Exists(_configPath))
        {
            WriteJsonSync(_configPath, new NinjaApiConfig());
        }
    }

    public async Task<DirectorySnapshot> GetSnapshotAsync()
    {
        await _lock.WaitAsync();
        try
        {
            var campus = ReadJsonSync<CampusData>(_campusPath) ?? CreateDefaultCampus();
            var ninja = ReadJsonSync<List<NinjaDevice>>(_ninjaPath) ?? [];
            var ad = ReadJsonSync<List<AdUser>>(_adPath) ?? [];
            var cfg = ReadJsonSync<NinjaApiConfig>(_configPath) ?? new NinjaApiConfig();

            return new DirectorySnapshot
            {
                Campus = campus,
                NinjaDevices = ninja,
                AdUsers = ad,
                NinjaConfig = ToSafeDto(cfg),
                NinjaUpdatedAtUtc = File.Exists(_ninjaPath) ? File.GetLastWriteTimeUtc(_ninjaPath) : null,
                AdUpdatedAtUtc = File.Exists(_adPath) ? File.GetLastWriteTimeUtc(_adPath) : null
            };
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task<CampusData> SaveCampusAsync(CampusData campus)
    {
        ArgumentNullException.ThrowIfNull(campus);
        campus.KnownPublicIps ??= [];
        campus.Buildings ??= [];

        await _lock.WaitAsync();
        try
        {
            if (File.Exists(_campusPath) && new FileInfo(_campusPath).Length > 2)
            {
                try
                {
                    File.Copy(_campusPath, _campusPath + ".bak", overwrite: true);
                }
                catch
                {
                    // Best-effort rolling backup; never block saving campus.json.
                }
            }

            campus.UpdatedAtUtc = DateTime.UtcNow;
            WriteJsonSync(_campusPath, campus);
            return campus;
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task<ImportResult> UpsertNinjaDevicesAsync(
        List<NinjaDevice> incoming,
        bool replaceAll,
        bool autoPlaceByLocation,
        List<string> headers,
        List<string> warnings,
        bool pruneMissingFromMap = false)
    {
        await _lock.WaitAsync();
        try
        {
            var existing = ReadJsonSync<List<NinjaDevice>>(_ninjaPath) ?? [];
            var resultWarnings = warnings != null ? new List<string>(warnings) : [];

            if (replaceAll && incoming.Count == 0 && existing.Count > 0)
            {
                resultWarnings.Add("Sync returned 0 devices; skipped removing existing devices to protect your map.");
                return new ImportResult
                {
                    ImportedCount = 0,
                    UpdatedCount = 0,
                    RemovedCount = 0,
                    RemovedFromMapCount = 0,
                    TotalCount = existing.Count,
                    AutoPlacedCount = 0,
                    DetectedColumns = headers,
                    Warnings = resultWarnings
                };
            }

            var existingKeys = new HashSet<string>(
                existing.Select(MakeDeviceKey).Where(k => !string.IsNullOrWhiteSpace(k)),
                StringComparer.OrdinalIgnoreCase);

            var map = new Dictionary<string, NinjaDevice>(StringComparer.OrdinalIgnoreCase);
            if (!replaceAll)
            {
                foreach (var d in existing)
                {
                    var key = MakeDeviceKey(d);
                    if (!string.IsNullOrWhiteSpace(key)) map[key] = d;
                }
            }

            int imported = 0, updated = 0;
            foreach (var dev in incoming)
            {
                var key = MakeDeviceKey(dev);
                if (string.IsNullOrWhiteSpace(key)) continue;
                if (existingKeys.Contains(key)) updated++;
                else imported++;
                map[key] = dev;
            }

            int removedCount = replaceAll ? existingKeys.Count(k => !map.ContainsKey(k)) : 0;

            var merged = map.Values
                .OrderBy(d => d.LocationTag, StringComparer.OrdinalIgnoreCase)
                .ThenBy(d => d.Hostname, StringComparer.OrdinalIgnoreCase)
                .ToList();

            WriteJsonSync(_ninjaPath, merged);

            int removedFromMap = 0;
            int relocatedCount = 0;
            int autoPlaced = 0;
            if (pruneMissingFromMap || autoPlaceByLocation || merged.Count > 0)
            {
                var campus = ReadJsonSync<CampusData>(_campusPath) ?? CreateDefaultCampus();
                if (pruneMissingFromMap)
                {
                    var activeHosts = new HashSet<string>(map.Keys, StringComparer.OrdinalIgnoreCase);
                    removedFromMap = PruneDeletedNinjaStations(campus, activeHosts, existingKeys);
                }
                if (merged.Count > 0)
                {
                    relocatedCount = ReconcileMovedNinjaStations(campus, map);
                }
                if (autoPlaceByLocation)
                {
                    autoPlaced = AutoPlaceDevicesByLocation(campus, merged, clearExisting: false);
                }
                if (removedFromMap > 0 || relocatedCount > 0 || autoPlaced > 0)
                {
                    if (File.Exists(_campusPath) && new FileInfo(_campusPath).Length > 2)
                    {
                        try
                        {
                            File.Copy(_campusPath, _campusPath + ".bak", overwrite: true);
                        }
                        catch
                        {
                            // Best-effort rolling backup; never block saving campus.json.
                        }
                    }

                    campus.UpdatedAtUtc = DateTime.UtcNow;
                    WriteJsonSync(_campusPath, campus);
                }
            }

            return new ImportResult
            {
                ImportedCount = imported,
                UpdatedCount = updated,
                RemovedCount = removedCount,
                RemovedFromMapCount = removedFromMap,
                RelocatedCount = relocatedCount,
                TotalCount = merged.Count,
                AutoPlacedCount = autoPlaced,
                DetectedColumns = headers,
                Warnings = resultWarnings
            };
        }
        finally
        {
            _lock.Release();
        }
    }

    private static string NormalizeHostKey(string? host)
    {
        var trimmed = host?.Trim() ?? "";
        if (string.IsNullOrWhiteSpace(trimmed)) return "";
        if (trimmed.Contains('.') && !IPAddress.TryParse(trimmed, out _))
        {
            return trimmed.Split('.')[0];
        }
        return trimmed;
    }

    private static string MakeDeviceKey(NinjaDevice d)
    {
        // Merge devices by normalized hostname (case-insensitive, FQDN stripped).
        return NormalizeHostKey(d.Hostname);
    }

    private static bool IsSharedNonNinjaGear(string? kind)
    {
        if (string.IsNullOrWhiteSpace(kind)) return false;
        return kind.Equals("printer", StringComparison.OrdinalIgnoreCase)
            || kind.Equals("kiosk", StringComparison.OrdinalIgnoreCase)
            || kind.Equals("av", StringComparison.OrdinalIgnoreCase);
    }

    public static int PruneDeletedNinjaStations(
        CampusData campus,
        HashSet<string> activeHosts,
        HashSet<string> previousNinjaHosts)
    {
        int removed = 0;
        foreach (var b in campus.Buildings ?? [])
        {
            foreach (var f in b.Floors ?? [])
            {
                if (f.Stations == null || f.Stations.Count == 0) continue;
                int before = f.Stations.Count;
                f.Stations.RemoveAll(st =>
                {
                    var key = NormalizeHostKey(st.Hostname);
                    if (string.IsNullOrEmpty(key)) return false;
                    if (activeHosts.Contains(key)) return false;
                    // Keep non-Ninja shared gear (printers/kiosks/AV) unless it was previously tracked in NinjaOne.
                    if (IsSharedNonNinjaGear(st.Kind) && !previousNinjaHosts.Contains(key)) return false;
                    return true;
                });
                removed += before - f.Stations.Count;
            }
        }
        return removed;
    }

    public static bool MatchesBuildingLocation(Building b, string? locationTag)
    {
        var tag = locationTag?.Trim() ?? "";
        if (string.IsNullOrEmpty(tag)) return false;
        var expected = !string.IsNullOrWhiteSpace(b.NinjaLocation)
            ? b.NinjaLocation.Trim()
            : (b.Code?.Trim() ?? "");
        return !string.IsNullOrEmpty(expected)
            && tag.Equals(expected, StringComparison.OrdinalIgnoreCase);
    }

    public static int ReconcileMovedNinjaStations(
        CampusData campus,
        Dictionary<string, NinjaDevice> activeByHost)
    {
        int relocated = 0;
        foreach (var b in campus.Buildings ?? [])
        {
            var expected = !string.IsNullOrWhiteSpace(b.NinjaLocation)
                ? b.NinjaLocation.Trim()
                : (b.Code?.Trim() ?? "");
            if (string.IsNullOrEmpty(expected)) continue;

            foreach (var f in b.Floors ?? [])
            {
                if (f.Stations == null || f.Stations.Count == 0) continue;
                int before = f.Stations.Count;
                f.Stations.RemoveAll(st =>
                {
                    var key = NormalizeHostKey(st.Hostname);
                    if (string.IsNullOrEmpty(key)) return false;
                    if (!activeByHost.TryGetValue(key, out var dev)) return false;
                    var devLoc = (dev.LocationTag ?? "").Trim();
                    // Guard against empty location from a transient /v2/locations API failure.
                    if (string.IsNullOrWhiteSpace(devLoc)) return false;
                    return !MatchesBuildingLocation(b, devLoc);
                });
                relocated += before - f.Stations.Count;
            }
        }
        return relocated;
    }

    public static int AutoPlaceDevicesByLocation(CampusData campus, List<NinjaDevice> devices, bool clearExisting)
    {
        if (clearExisting)
        {
            foreach (var b in campus.Buildings)
                foreach (var f in b.Floors)
                    f.Stations.Clear();
        }

        // Track already-placed hostnames across all buildings
        var placedHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var b in campus.Buildings)
        {
            foreach (var f in b.Floors)
            {
                foreach (var st in f.Stations)
                {
                    var hk = NormalizeHostKey(st.Hostname);
                    if (!string.IsNullOrEmpty(hk))
                        placedHosts.Add(hk);
                }
            }
        }

        // Map Ninja Location -> Building
        var bldgByLoc = new Dictionary<string, Building>(StringComparer.OrdinalIgnoreCase);
        foreach (var b in campus.Buildings)
        {
            if (!string.IsNullOrWhiteSpace(b.NinjaLocation))
                bldgByLoc[b.NinjaLocation.Trim()] = b;
            if (!string.IsNullOrWhiteSpace(b.Code) && !bldgByLoc.ContainsKey(b.Code.Trim()))
                bldgByLoc[b.Code.Trim()] = b;
        }

        // Track stale hostnames so they stay grouped in the virtual Stale Annex instead of real floor plans
        var staleHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var dev in devices)
        {
            var hk = NormalizeHostKey(dev.Hostname);
            if (!string.IsNullOrEmpty(hk) &&
                string.Equals(dev.Status, "Stale", StringComparison.OrdinalIgnoreCase))
            {
                staleHosts.Add(hk);
            }
        }

        // Group newly-eligible workstation/agent devices by matched building
        var toPlaceByBldg = new Dictionary<string, List<NinjaDevice>>();
        foreach (var dev in devices)
        {
            var hk = NormalizeHostKey(dev.Hostname);
            if (string.IsNullOrEmpty(hk)) continue;
            if (placedHosts.Contains(hk)) continue;
            if (string.Equals(dev.Status, "Stale", StringComparison.OrdinalIgnoreCase)) continue;

            // Only auto-place Agent workstations (Desktops, Laptops, Servers) whose Location maps to a building.
            // Mobile devices (iPads/iPhones/Android), IT Storage, and Unknown stay tidy in the Unassigned tray!
            if (!string.Equals(dev.AgentType, "Agent", StringComparison.OrdinalIgnoreCase)) continue;
            if (string.IsNullOrWhiteSpace(dev.LocationTag)) continue;

            if (!bldgByLoc.TryGetValue(dev.LocationTag.Trim(), out var targetBldg)) continue;

            if (!toPlaceByBldg.TryGetValue(targetBldg.Id, out var list))
            {
                list = [];
                toPlaceByBldg[targetBldg.Id] = list;
            }
            list.Add(dev);
            placedHosts.Add(hk);
        }

        int totalPlaced = 0;

        foreach (var b in campus.Buildings)
        {
            if (!toPlaceByBldg.TryGetValue(b.Id, out var batch) || batch.Count == 0) continue;
            var floor = b.Floors.OrderBy(f => f.Level).FirstOrDefault();
            if (floor == null) continue;

            // Sort cleanly: fixed desktops/workstations first, then laptops
            var ordered = batch
                .OrderBy(d => d.DeviceType.Contains("Laptop", StringComparison.OrdinalIgnoreCase) ? 1 : 0)
                .ThenBy(d => d.Hostname, StringComparer.OrdinalIgnoreCase)
                .ToList();

            double usableW = Math.Max(8, b.WidthMeters - 4.0);
            double usableD = Math.Max(6, b.DepthMeters - 4.0);
            int existingCount = floor.Stations.Count(s => { var hk = NormalizeHostKey(s.Hostname); return string.IsNullOrEmpty(hk) || !staleHosts.Contains(hk); });
            int totalSlots = existingCount + ordered.Count;

            int cols = Math.Max(2, (int)Math.Ceiling(Math.Sqrt(totalSlots * (usableW / usableD))));
            int rows = Math.Max(1, (int)Math.Ceiling((double)totalSlots / cols));

            double stepX = cols > 1 ? usableW / (cols - 1) : 0;
            double stepY = rows > 1 ? usableD / (rows - 1) : 0;
            double startX = -usableW / 2.0;
            double startY = usableD / 2.0;

            for (int i = 0; i < ordered.Count; i++)
            {
                var dev = ordered[i];
                int slot = existingCount + i;
                int c = slot % cols;
                int r = slot / cols;

                double x = Math.Round((cols > 1 ? startX + c * stepX : 0) * 2) / 2.0;
                double y = Math.Round((rows > 1 ? startY - r * stepY : 0) * 2) / 2.0;

                string kind = dev.DeviceType.Contains("Laptop", StringComparison.OrdinalIgnoreCase)
                    ? "laptop"
                    : "workstation";

                floor.Stations.Add(new Station
                {
                    Id = "st-" + Guid.NewGuid().ToString("N")[..8],
                    Label = !string.IsNullOrWhiteSpace(dev.DisplayName) ? dev.DisplayName : dev.Hostname,
                    Kind = kind,
                    X = x,
                    Y = y,
                    Hostname = dev.Hostname,
                    Notes = ""
                });
                totalPlaced++;
            }
        }

        return totalPlaced;
    }

    public async Task<ImportResult> UpsertAdUsersAsync(List<AdUser> incoming, bool replaceAll, List<string> headers, List<string> warnings)
    {
        await _lock.WaitAsync();
        try
        {
            var existing = replaceAll ? [] : (ReadJsonSync<List<AdUser>>(_adPath) ?? []);
            var map = new Dictionary<string, AdUser>(StringComparer.OrdinalIgnoreCase);
            foreach (var u in existing)
            {
                var key = !string.IsNullOrWhiteSpace(u.SamAccountName) ? u.SamAccountName : u.DisplayName;
                if (!string.IsNullOrWhiteSpace(key)) map[key] = u;
            }

            int imported = 0, updated = 0;
            foreach (var u in incoming)
            {
                var key = !string.IsNullOrWhiteSpace(u.SamAccountName) ? u.SamAccountName : u.DisplayName;
                if (string.IsNullOrWhiteSpace(key)) continue;
                if (map.ContainsKey(key)) updated++;
                else imported++;
                map[key] = u;
            }

            var merged = map.Values.OrderBy(u => u.DisplayName, StringComparer.OrdinalIgnoreCase).ToList();
            WriteJsonSync(_adPath, merged);

            return new ImportResult
            {
                ImportedCount = imported,
                UpdatedCount = updated,
                TotalCount = merged.Count,
                DetectedColumns = headers,
                Warnings = warnings
            };
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task<NinjaApiConfig> GetNinjaConfigInternalAsync()
    {
        await _lock.WaitAsync();
        try
        {
            return ReadJsonSync<NinjaApiConfig>(_configPath) ?? new NinjaApiConfig();
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task<NinjaApiConfigDto> SaveNinjaConfigAsync(NinjaApiConfigDto incoming)
    {
        await _lock.WaitAsync();
        try
        {
            var current = ReadJsonSync<NinjaApiConfig>(_configPath) ?? new NinjaApiConfig();
            var normalizedBase = NinjaApiClient.NormalizeAndValidateBaseUrl(incoming.BaseUrl);
            var oldHost = NinjaApiClient.GetHostOrNull(current.BaseUrl);
            var newHost = NinjaApiClient.GetHostOrNull(normalizedBase);
            bool hostChanged = oldHost != null && newHost != null && !string.Equals(oldHost, newHost, StringComparison.OrdinalIgnoreCase);

            current.BaseUrl = normalizedBase;
            current.ClientId = incoming.ClientId?.Trim() ?? "";
            current.Scope = string.IsNullOrWhiteSpace(incoming.Scope) ? "monitoring" : incoming.Scope.Trim();
            current.PollIntervalMinutes = Math.Clamp(incoming.PollIntervalMinutes, 0, 1440);
            current.AutoPlaceOnPoll = incoming.AutoPlaceOnPoll;
            current.SyncAlerts = incoming.SyncAlerts;

            if (!string.IsNullOrWhiteSpace(incoming.ClientSecret))
            {
                current.ClientSecret = incoming.ClientSecret.Trim();
            }
            else if (hostChanged)
            {
                // Never carry a saved secret over to a different host.
                current.ClientSecret = "";
                current.DiscoveredLocations = [];
                current.LastSyncError = null;
            }

            WriteJsonSync(_configPath, current);
            return ToSafeDto(current);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task UpdateNinjaSyncStampAsync(int deviceCount)
    {
        await RecordNinjaSyncSuccessAsync(deviceCount, 0, []);
    }

    public async Task RecordNinjaSyncSuccessAsync(int deviceCount, int alertCount, List<string> locations)
    {
        await _lock.WaitAsync();
        try
        {
            var current = ReadJsonSync<NinjaApiConfig>(_configPath) ?? new NinjaApiConfig();
            var now = DateTime.UtcNow;
            current.LastAttemptUtc = now;
            current.LastSyncedUtc = now;
            current.LastSyncError = null;
            current.LastDeviceCount = deviceCount;
            current.LastAlertCount = alertCount;
            if (locations != null && locations.Count > 0)
            {
                current.DiscoveredLocations = locations
                    .Where(l => !string.IsNullOrWhiteSpace(l))
                    .Distinct(StringComparer.OrdinalIgnoreCase)
                    .OrderBy(l => l, StringComparer.OrdinalIgnoreCase)
                    .ToList();
            }
            WriteJsonSync(_configPath, current);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task RecordNinjaSyncErrorAsync(string error)
    {
        await _lock.WaitAsync();
        try
        {
            var current = ReadJsonSync<NinjaApiConfig>(_configPath) ?? new NinjaApiConfig();
            current.LastAttemptUtc = DateTime.UtcNow;
            current.LastSyncError = error;
            WriteJsonSync(_configPath, current);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task SaveDiscoveredLocationsAsync(List<string> locations)
    {
        if (locations == null || locations.Count == 0) return;
        await _lock.WaitAsync();
        try
        {
            var current = ReadJsonSync<NinjaApiConfig>(_configPath) ?? new NinjaApiConfig();
            current.DiscoveredLocations = locations
                .Where(l => !string.IsNullOrWhiteSpace(l))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .OrderBy(l => l, StringComparer.OrdinalIgnoreCase)
                .ToList();
            WriteJsonSync(_configPath, current);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task RestoreSnapshotAsync(DirectorySnapshot snapshot)
    {
        await _lock.WaitAsync();
        try
        {
            if (snapshot.Campus != null) WriteJsonSync(_campusPath, snapshot.Campus);
            if (snapshot.NinjaDevices != null) WriteJsonSync(_ninjaPath, snapshot.NinjaDevices);
            if (snapshot.AdUsers != null) WriteJsonSync(_adPath, snapshot.AdUsers);
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task ResetCampusShellsAsync()
    {
        await _lock.WaitAsync();
        try
        {
            WriteJsonSync(_campusPath, CreateDefaultCampus());
        }
        finally
        {
            _lock.Release();
        }
    }

    public async Task ClearStationsOnlyAsync()
    {
        await _lock.WaitAsync();
        try
        {
            var campus = ReadJsonSync<CampusData>(_campusPath) ?? CreateDefaultCampus();
            foreach (var b in campus.Buildings)
                foreach (var f in b.Floors)
                    f.Stations.Clear();
            campus.UpdatedAtUtc = DateTime.UtcNow;
            WriteJsonSync(_campusPath, campus);
        }
        finally
        {
            _lock.Release();
        }
    }

    private static NinjaApiConfigDto ToSafeDto(NinjaApiConfig c) => new()
    {
        BaseUrl = c.BaseUrl,
        ClientId = c.ClientId,
        HasClientSecret = !string.IsNullOrWhiteSpace(c.ClientSecret),
        Scope = c.Scope,
        PollIntervalMinutes = c.PollIntervalMinutes,
        AutoPlaceOnPoll = c.AutoPlaceOnPoll,
        SyncAlerts = c.SyncAlerts,
        LastSyncedUtc = c.LastSyncedUtc,
        LastAttemptUtc = c.LastAttemptUtc,
        LastSyncError = c.LastSyncError,
        LastDeviceCount = c.LastDeviceCount,
        LastAlertCount = c.LastAlertCount,
        DiscoveredLocations = c.DiscoveredLocations ?? []
    };

    private static T? ReadJsonSync<T>(string path)
    {
        if (!File.Exists(path)) return default;
        var text = File.ReadAllText(path);
        return JsonSerializer.Deserialize<T>(text, JsonOpts);
    }

    private static void WriteJsonSync<T>(string path, T value)
    {
        var tmp = $"{path}.{Guid.NewGuid():N}.tmp";
        var json = JsonSerializer.Serialize(value, JsonOpts);
        try
        {
            using (var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
            using (var sw = new StreamWriter(fs, new UTF8Encoding(false)))
            {
                sw.Write(json);
                sw.Flush();
                fs.Flush(flushToDisk: true);
            }

            const int maxAttempts = 4;
            for (int attempt = 1; attempt <= maxAttempts; attempt++)
            {
                try
                {
                    File.Move(tmp, path, overwrite: true);
                    return;
                }
                catch (Exception ex) when ((ex is IOException || ex is UnauthorizedAccessException) && attempt < maxAttempts)
                {
                    Thread.Sleep(40 * attempt);
                }
            }
        }
        catch
        {
            try
            {
                if (File.Exists(tmp)) File.Delete(tmp);
            }
            catch
            {
                // Ignore temp cleanup failure.
            }
            throw;
        }
    }

    private static List<Wall> BoxWalls(string prefix, double w, double d)
    {
        double hw = w / 2.0, hd = d / 2.0;
        return
        [
            new() { Id = $"{prefix}-n", X1 = -hw, Y1 = hd, X2 = hw, Y2 = hd, Thickness = 0.24, Height = 2.7, Kind = "exterior" },
            new() { Id = $"{prefix}-s", X1 = -hw, Y1 = -hd, X2 = hw, Y2 = -hd, Thickness = 0.24, Height = 2.7, Kind = "exterior" },
            new() { Id = $"{prefix}-w", X1 = -hw, Y1 = -hd, X2 = -hw, Y2 = hd, Thickness = 0.24, Height = 2.7, Kind = "exterior" },
            new() { Id = $"{prefix}-e", X1 = hw, Y1 = -hd, X2 = hw, Y2 = hd, Thickness = 0.24, Height = 2.7, Kind = "exterior" },
        ];
    }

    public static CampusData CreateDefaultCampus() => new()
    {
        OrganizationName = "My Organization",
        DefaultCenter = new(-104.9903, 39.7392),
        DefaultZoom = 15.0,
        Buildings =
        [
            new Building
            {
                Id = "bldg-hq",
                Name = "Main Office",
                Code = "HQ",
                NinjaLocation = "HQ",
                Address = "100 Main St",
                Department = "Administration & Operations",
                Color = "#2563eb",
                Notes = "Use 'Locate' in Building Settings to snap to your real street address, then 'Align Roof' to match the satellite footprint.",
                Origin = new(-104.9903, 39.7392),
                WidthMeters = 36,
                DepthMeters = 24,
                BearingDeg = 0,
                FloorHeightMeters = 3.8,
                Floors =
                [
                    new Floor { Id = "hq-f1", Level = 1, Name = "Floor 1", ShortLabel = "1F", Walls = BoxWalls("hq1", 36, 24) },
                    new Floor { Id = "hq-f2", Level = 2, Name = "Floor 2", ShortLabel = "2F", Walls = BoxWalls("hq2", 36, 24) }
                ]
            },
            new Building
            {
                Id = "bldg-annex",
                Name = "East Annex",
                Code = "ANNEX",
                NinjaLocation = "ANNEX",
                Address = "200 Main St",
                Department = "Operations",
                Color = "#0f766e",
                Notes = "Sample secondary building. Add, rename, or delete buildings as needed.",
                Origin = new(-104.9885, 39.7398),
                WidthMeters = 28,
                DepthMeters = 18,
                BearingDeg = 0,
                FloorHeightMeters = 3.8,
                Floors =
                [
                    new Floor { Id = "anx-f1", Level = 1, Name = "Floor 1", ShortLabel = "1F", Walls = BoxWalls("anx1", 28, 18) }
                ]
            }
        ]
    };
}
