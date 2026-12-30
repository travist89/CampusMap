namespace CampusMap.Models;

public class CampusData
{
    public string OrganizationName { get; set; } = "My Organization";
    public GeoPoint DefaultCenter { get; set; } = new(-104.9903, 39.7392);
    public double DefaultZoom { get; set; } = 13.7;
    public DateTime UpdatedAtUtc { get; set; } = DateTime.UtcNow;
    public List<string> KnownPublicIps { get; set; } = [];
    public List<Building> Buildings { get; set; } = [];
}

public record GeoPoint(double Lng, double Lat);

public class Building
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Name { get; set; } = "New Building";
    public string Code { get; set; } = "BLDG";
    public string NinjaLocation { get; set; } = ""; // Matches NinjaOne CSV "Location" column (e.g. HQ, Annex)
    public string PublicIp { get; set; } = ""; // Known public WAN IP(s), comma/space separated
    public string Address { get; set; } = "";
    public string Department { get; set; } = "";
    public string Color { get; set; } = "#2563eb";
    public string Notes { get; set; } = "";
    public GeoPoint Origin { get; set; } = new(-104.9903, 39.7392);
    public double WidthMeters { get; set; } = 36;
    public double DepthMeters { get; set; } = 24;
    public double BearingDeg { get; set; } = 0;
    public double FloorHeightMeters { get; set; } = 3.8;
    public List<double[]>? FootprintLocal { get; set; }
    public List<Floor> Floors { get; set; } = [];
}

public class Floor
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public int Level { get; set; } = 1;
    public string Name { get; set; } = "Floor 1";
    public string ShortLabel { get; set; } = "1F";
    public TracingImage? TracingImage { get; set; }
    public List<Room> Rooms { get; set; } = [];
    public List<Wall> Walls { get; set; } = [];
    public List<Station> Stations { get; set; } = [];
}

public class TracingImage
{
    public string Url { get; set; } = "";
    public string FileName { get; set; } = "";
    public double Opacity { get; set; } = 0.45;
    public double Scale { get; set; } = 1.0;
    public double OffsetX { get; set; } = 0;
    public double OffsetY { get; set; } = 0;
    public double RotationDeg { get; set; } = 0;
    public bool Visible { get; set; } = true;
}

public class Room
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Name { get; set; } = "Room";
    public string RoomNumber { get; set; } = "";
    public string Department { get; set; } = "";
    public string Type { get; set; } = "office"; // office | open | conference | lobby | hallway | utility
    public string Color { get; set; } = "#dbeafe";
    public List<double[]> Points { get; set; } = [];
}

public class Wall
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public double X1 { get; set; }
    public double Y1 { get; set; }
    public double X2 { get; set; }
    public double Y2 { get; set; }
    public double Thickness { get; set; } = 0.18;
    public double Height { get; set; } = 2.5;
    public string Kind { get; set; } = "interior"; // exterior | interior | glass | half
}

public class Station
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Label { get; set; } = "Desk";
    public string Kind { get; set; } = "workstation"; // workstation | laptop | mobile | printer | kiosk | av
    public double X { get; set; }
    public double Y { get; set; }
    public double RotationDeg { get; set; } = 0;
    public string Hostname { get; set; } = "";
    public string AssetTag { get; set; } = "";
    public string PortJack { get; set; } = "";
    public string ManualUserName { get; set; } = "";
    public string ManualTitle { get; set; } = "";
    public string ManualDepartment { get; set; } = "";
    public string ManualExtension { get; set; } = "";
    public bool PreferManualUser { get; set; } = false;
    public List<Accessory> Accessories { get; set; } = [];
    public string Notes { get; set; } = "";
}

public class Accessory
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Type { get; set; } = "Monitor"; // Monitor | Dock | Phone | Printer | Scanner | UPS | Webcam | Headset | BadgeReader | Other
    public string Label { get; set; } = "";
    public string Model { get; set; } = "";
    public string Serial { get; set; } = "";
    public string AssetTag { get; set; } = "";
    public string Notes { get; set; } = "";
}

public class NinjaAlert
{
    public string Uid { get; set; } = "";
    public string Severity { get; set; } = "";
    public string Priority { get; set; } = "";
    public string SourceType { get; set; } = "";
    public string ConditionName { get; set; } = "";
    public string Subject { get; set; } = "";
    public string Message { get; set; } = "";
    public string CreatedAtIso { get; set; } = "";
}

public class NinjaDevice
{
    public string Hostname { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string LastLoggedInUser { get; set; } = "";
    public string Status { get; set; } = "Unknown"; // Online | Offline | Stale | Unknown
    public string DeviceType { get; set; } = "Workstation"; // Windows Desktop | Windows Laptop | Apple iPad | Android | etc.
    public string AgentType { get; set; } = "Agent"; // Agent | Mobile Device | Network / Unmanaged
    public string Policy { get; set; } = "";
    public string Manufacturer { get; set; } = "";
    public string Model { get; set; } = "";
    public string SerialNumber { get; set; } = "";
    public string OsName { get; set; } = "";
    public string OsReleaseId { get; set; } = "";
    public bool NeedsReboot { get; set; }
    public string MaintenanceStatus { get; set; } = "";
    public string Domain { get; set; } = "";
    public string IpAddress { get; set; } = "";
    public string PublicIp { get; set; } = "";
    public string MacAddress { get; set; } = "";
    public string Cpu { get; set; } = "";
    public string RamGb { get; set; } = "";
    public string DiskSummary { get; set; } = "";
    public int? DiskUsagePct { get; set; }
    public string WifiSsid { get; set; } = "";
    public string LocationTag { get; set; } = "";
    public string LastContact { get; set; } = "";
    public string LastContactIso { get; set; } = "";
    public string LastBootTime { get; set; } = "";
    public string OsInstallDate { get; set; } = "";
    public string NinjaDeviceId { get; set; } = "";
    public List<NinjaAlert> Alerts { get; set; } = [];
    public int AlertCount => Alerts?.Count ?? 0;
    public Dictionary<string, string> ExtraFields { get; set; } = new(StringComparer.OrdinalIgnoreCase);
}

public class AdUser
{
    public string SamAccountName { get; set; } = "";
    public string UserPrincipalName { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string Title { get; set; } = "";
    public string Department { get; set; } = "";
    public string Email { get; set; } = "";
    public string Phone { get; set; } = "";
    public string Extension { get; set; } = "";
    public string Office { get; set; } = "";
    public string Manager { get; set; } = "";
    public bool Enabled { get; set; } = true;
}

public class NinjaApiConfig
{
    public string BaseUrl { get; set; } = "https://app.ninjarmm.com";
    public string ClientId { get; set; } = "";
    public string ClientSecret { get; set; } = "";
    public string Scope { get; set; } = "monitoring";
    public int PollIntervalMinutes { get; set; } = 0; // 0 = manual/off
    public bool AutoPlaceOnPoll { get; set; } = true;
    public bool SyncAlerts { get; set; } = true;
    public DateTime? LastSyncedUtc { get; set; }
    public DateTime? LastAttemptUtc { get; set; }
    public string? LastSyncError { get; set; }
    public int LastDeviceCount { get; set; }
    public int LastAlertCount { get; set; }
    public List<string> DiscoveredLocations { get; set; } = [];
}

public class NinjaApiConfigDto
{
    public string BaseUrl { get; set; } = "https://app.ninjarmm.com";
    public string ClientId { get; set; } = "";
    public bool HasClientSecret { get; set; }
    public string? ClientSecret { get; set; }
    public string Scope { get; set; } = "monitoring";
    public int PollIntervalMinutes { get; set; } = 0;
    public bool AutoPlaceOnPoll { get; set; } = true;
    public bool SyncAlerts { get; set; } = true;
    public DateTime? LastSyncedUtc { get; set; }
    public DateTime? LastAttemptUtc { get; set; }
    public string? LastSyncError { get; set; }
    public int LastDeviceCount { get; set; }
    public int LastAlertCount { get; set; }
    public List<string> DiscoveredLocations { get; set; } = [];
}

public class NinjaTestResult
{
    public bool Ok { get; set; }
    public string BaseUrl { get; set; } = "";
    public string Scope { get; set; } = "";
    public int OrganizationCount { get; set; }
    public List<string> Organizations { get; set; } = [];
    public int LocationCount { get; set; }
    public List<string> Locations { get; set; } = [];
    public int SampleDeviceCount { get; set; }
    public bool AlertsAccessible { get; set; }
    public int ActiveAlertCount { get; set; }
    public List<string> Warnings { get; set; } = [];
}

public class NinjaSyncStatusDto
{
    public bool IsSyncing { get; set; }
    public bool PollingEnabled { get; set; }
    public int PollIntervalMinutes { get; set; }
    public DateTime? LastSyncedUtc { get; set; }
    public DateTime? LastAttemptUtc { get; set; }
    public string? LastSyncError { get; set; }
    public int LastDeviceCount { get; set; }
    public int LastAlertCount { get; set; }
    public List<string> DiscoveredLocations { get; set; } = [];
}

public class ImportResult
{
    public int ImportedCount { get; set; }
    public int UpdatedCount { get; set; }
    public int RemovedCount { get; set; }
    public int RemovedFromMapCount { get; set; }
    public int RelocatedCount { get; set; }
    public int TotalCount { get; set; }
    public int AutoPlacedCount { get; set; }
    public int ActiveAlertCount { get; set; }
    public List<string> DiscoveredLocations { get; set; } = [];
    public List<string> DetectedColumns { get; set; } = [];
    public List<string> Warnings { get; set; } = [];
}

public class DirectorySnapshot
{
    public CampusData Campus { get; set; } = new();
    public List<NinjaDevice> NinjaDevices { get; set; } = [];
    public List<AdUser> AdUsers { get; set; } = [];
    public NinjaApiConfigDto NinjaConfig { get; set; } = new();
    public DateTime? NinjaUpdatedAtUtc { get; set; }
    public DateTime? AdUpdatedAtUtc { get; set; }
}
