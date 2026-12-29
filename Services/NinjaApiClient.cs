using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.RegularExpressions;
using CampusMap.Models;

namespace CampusMap.Services;

public class NinjaApiClient
{
    private readonly IHttpClientFactory _httpFactory;
    private readonly SemaphoreSlim _tokenLock = new(1, 1);

    private string? _cachedToken;
    private string? _cachedTokenKey;
    private DateTimeOffset _cachedTokenExpiresAt = DateTimeOffset.MinValue;

    private static readonly HashSet<string> PlaceholderSerials = new(StringComparer.OrdinalIgnoreCase)
    {
        "Default string",
        "To Be Filled By O.E.M.",
        "None",
        "Unknown",
        "System Serial Number"
    };

    private static readonly string[] LaptopChassisTokens =
    [
        "LAPTOP", "NOTEBOOK", "PORTABLE", "SUB_NOTEBOOK", "SUB NOTEBOOK", "CONVERTIBLE", "DETACHABLE"
    ];

    public NinjaApiClient(IHttpClientFactory httpFactory)
    {
        _httpFactory = httpFactory;
    }

    public static string NormalizeAndValidateBaseUrl(string? raw)
    {
        var value = string.IsNullOrWhiteSpace(raw) ? "https://app.ninjarmm.com" : raw.Trim().TrimEnd('/');
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri))
        {
            throw new InvalidOperationException("NinjaOne Instance URL must be a valid URL (for example https://app.ninjarmm.com).");
        }

        bool isLocalHttp = uri.Scheme.Equals(Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase)
            && (uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase)
                || uri.Host.Equals("127.0.0.1", StringComparison.OrdinalIgnoreCase));

        if (!uri.Scheme.Equals(Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) && !isLocalHttp)
        {
            throw new InvalidOperationException("NinjaOne Instance URL must use https:// (plain http:// is only allowed for localhost testing).");
        }

        return value;
    }

    public static string? GetHostOrNull(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (!Uri.TryCreate(raw.Trim(), UriKind.Absolute, out var uri)) return null;
        return $"{uri.Scheme}://{uri.Authority}".ToLowerInvariant();
    }

    public async Task<List<NinjaDevice>> FetchDevicesAsync(NinjaApiConfig config, CancellationToken ct = default)
    {
        var payload = await FetchSyncPayloadAsync(config, ct);
        return payload.Devices;
    }

    public async Task<(List<NinjaDevice> Devices, List<string> Locations, int AlertCount, List<string> Warnings)> FetchSyncPayloadAsync(
        NinjaApiConfig config,
        CancellationToken ct = default)
    {
        var (baseUrl, clientId, clientSecret, scope) = ValidateCredentials(config);
        var warnings = new List<string>();

        // 1. Fetch locations so locationId resolves to a readable LocationTag even when references.location is omitted.
        var locationById = new Dictionary<int, string>();
        try
        {
            var locRows = await FetchPagedArrayAsync(baseUrl, "/v2/locations", 500, 10, clientId, clientSecret, scope, ct);
            foreach (var loc in locRows)
            {
                if (loc.TryGetProperty("id", out var idProp) && idProp.TryGetInt32(out var idVal))
                {
                    var name = GetStr(loc, "name").Trim();
                    if (!string.IsNullOrWhiteSpace(name))
                    {
                        locationById[idVal] = name;
                    }
                }
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            warnings.Add($"Could not fetch /v2/locations: {ex.Message}");
        }

        // 2. Fetch detailed devices across all pages.
        var deviceRows = await FetchPagedArrayAsync(baseUrl, "/v2/devices-detailed", 500, 25, clientId, clientSecret, scope, ct);
        var allDevices = new List<NinjaDevice>(deviceRows.Count);
        var deviceById = new Dictionary<string, NinjaDevice>(StringComparer.OrdinalIgnoreCase);

        foreach (var el in deviceRows)
        {
            var dev = MapDevice(el, locationById);
            if (string.IsNullOrWhiteSpace(dev.Hostname)) continue;
            allDevices.Add(dev);
            if (!string.IsNullOrWhiteSpace(dev.NinjaDeviceId))
            {
                deviceById[dev.NinjaDeviceId] = dev;
            }
        }

        // 3. Optionally fetch active alerts and attach them to each matching device.
        int attachedAlertCount = 0;
        if (config.SyncAlerts)
        {
            try
            {
                var alertBody = await SendAuthedGetAsync(baseUrl, "/v2/alerts", clientId, clientSecret, scope, ct);
                using var alertDoc = JsonDocument.Parse(alertBody);
                if (alertDoc.RootElement.ValueKind == JsonValueKind.Array)
                {
                    foreach (var el in alertDoc.RootElement.EnumerateArray())
                    {
                        var deviceId = el.TryGetProperty("deviceId", out var did) && did.ValueKind != JsonValueKind.Null
                            ? did.GetRawText().Trim('"')
                            : "";
                        if (string.IsNullOrWhiteSpace(deviceId)) continue;

                        if (!deviceById.TryGetValue(deviceId, out var target)) continue;

                        var alert = MapAlert(el);
                        target.Alerts.Add(alert);
                        attachedAlertCount++;
                    }
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                warnings.Add($"Could not fetch /v2/alerts: {ex.Message}");
            }
        }

        var discoveredLocations = locationById.Values
            .Concat(allDevices.Select(d => d.LocationTag))
            .Where(l => !string.IsNullOrWhiteSpace(l))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(l => l, StringComparer.OrdinalIgnoreCase)
            .ToList();

        return (allDevices, discoveredLocations, attachedAlertCount, warnings);
    }

    public async Task<NinjaTestResult> TestConnectionAsync(NinjaApiConfig config, CancellationToken ct = default)
    {
        var (baseUrl, clientId, clientSecret, scope) = ValidateCredentials(config);
        var result = new NinjaTestResult
        {
            Ok = false,
            BaseUrl = baseUrl,
            Scope = scope
        };

        // Ensure OAuth credentials succeed right away.
        _ = await GetAccessTokenAsync(baseUrl, clientId, clientSecret, scope, forceRefresh: false, ct);

        try
        {
            var orgRows = await FetchPagedArrayAsync(baseUrl, "/v2/organizations", 50, 2, clientId, clientSecret, scope, ct);
            result.Organizations = orgRows
                .Select(o => GetStr(o, "name").Trim())
                .Where(n => !string.IsNullOrWhiteSpace(n))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .OrderBy(n => n, StringComparer.OrdinalIgnoreCase)
                .ToList();
            result.OrganizationCount = orgRows.Count;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            result.Warnings.Add($"Organizations check failed: {ex.Message}");
        }

        try
        {
            var locRows = await FetchPagedArrayAsync(baseUrl, "/v2/locations", 500, 5, clientId, clientSecret, scope, ct);
            result.Locations = locRows
                .Select(l => GetStr(l, "name").Trim())
                .Where(n => !string.IsNullOrWhiteSpace(n))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .OrderBy(n => n, StringComparer.OrdinalIgnoreCase)
                .ToList();
            result.LocationCount = result.Locations.Count;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            result.Warnings.Add($"Locations check failed: {ex.Message}");
        }

        // Probe devices endpoint directly so we verify device-read access.
        var devBody = await SendAuthedGetAsync(baseUrl, "/v2/devices?pageSize=5", clientId, clientSecret, scope, ct);
        using (var devDoc = JsonDocument.Parse(devBody))
        {
            if (devDoc.RootElement.ValueKind == JsonValueKind.Array)
            {
                result.SampleDeviceCount = devDoc.RootElement.GetArrayLength();
            }
        }

        try
        {
            var alertBody = await SendAuthedGetAsync(baseUrl, "/v2/alerts", clientId, clientSecret, scope, ct);
            using var alertDoc = JsonDocument.Parse(alertBody);
            if (alertDoc.RootElement.ValueKind == JsonValueKind.Array)
            {
                result.AlertsAccessible = true;
                result.ActiveAlertCount = alertDoc.RootElement.GetArrayLength();
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            result.AlertsAccessible = false;
            result.Warnings.Add($"Alerts endpoint unavailable: {ex.Message}");
        }

        result.Ok = true;
        return result;
    }

    private static (string BaseUrl, string ClientId, string ClientSecret, string Scope) ValidateCredentials(NinjaApiConfig config)
    {
        var baseUrl = NormalizeAndValidateBaseUrl(config.BaseUrl);
        var clientId = config.ClientId?.Trim() ?? "";
        var clientSecret = config.ClientSecret?.Trim() ?? "";
        var scope = string.IsNullOrWhiteSpace(config.Scope) ? "monitoring" : config.Scope.Trim();

        if (string.IsNullOrWhiteSpace(clientId) || string.IsNullOrWhiteSpace(clientSecret))
        {
            throw new InvalidOperationException("NinjaOne API Client ID and Client Secret must be configured before connecting.");
        }

        return (baseUrl, clientId, clientSecret, scope);
    }

    private async Task<List<JsonElement>> FetchPagedArrayAsync(
        string baseUrl,
        string path,
        int pageSize,
        int maxPages,
        string clientId,
        string clientSecret,
        string scope,
        CancellationToken ct)
    {
        var items = new List<JsonElement>();
        int? after = null;

        for (int page = 0; page < maxPages; page++)
        {
            var sep = path.Contains('?') ? '&' : '?';
            var pathAndQuery = $"{path}{sep}pageSize={pageSize}" + (after.HasValue ? $"&after={after.Value}" : "");
            var body = await SendAuthedGetAsync(baseUrl, pathAndQuery, clientId, clientSecret, scope, ct);

            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) break;

            int countInPage = 0;
            int? maxId = null;

            foreach (var el in doc.RootElement.EnumerateArray())
            {
                countInPage++;
                if (el.TryGetProperty("id", out var idProp) && idProp.TryGetInt32(out var idVal))
                {
                    if (!maxId.HasValue || idVal > maxId.Value) maxId = idVal;
                }
                items.Add(el.Clone());
            }

            if (countInPage < pageSize || !maxId.HasValue) break;
            after = maxId;
        }

        return items;
    }

    private async Task<string> SendAuthedGetAsync(
        string baseUrl,
        string pathAndQuery,
        string clientId,
        string clientSecret,
        string scope,
        CancellationToken ct)
    {
        var http = _httpFactory.CreateClient("NinjaOne");
        var url = $"{baseUrl}{pathAndQuery}";
        bool retriedAfter401 = false;
        int rateLimitRetries = 0;

        while (true)
        {
            var token = await GetAccessTokenAsync(baseUrl, clientId, clientSecret, scope, forceRefresh: false, ct);
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

            using var resp = await http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);

            if (resp.StatusCode == HttpStatusCode.Unauthorized && !retriedAfter401)
            {
                retriedAfter401 = true;
                await InvalidateTokenAsync(baseUrl, clientId, clientSecret, scope, ct);
                _ = await GetAccessTokenAsync(baseUrl, clientId, clientSecret, scope, forceRefresh: true, ct);
                continue;
            }

            if ((resp.StatusCode == HttpStatusCode.TooManyRequests || resp.StatusCode == HttpStatusCode.ServiceUnavailable)
                && rateLimitRetries < 3)
            {
                var delay = GetRetryDelay(resp, rateLimitRetries);
                rateLimitRetries++;
                await Task.Delay(delay, ct);
                continue;
            }

            if (!resp.IsSuccessStatusCode)
            {
                throw new InvalidOperationException($"NinjaOne API GET {pathAndQuery} returned {(int)resp.StatusCode}: {Truncate(body, 320)}");
            }

            return body;
        }
    }

    private static TimeSpan GetRetryDelay(HttpResponseMessage resp, int attempt)
    {
        if (resp.Headers.RetryAfter?.Delta is { } delta)
        {
            var seconds = Math.Clamp(delta.TotalSeconds, 1, 30);
            return TimeSpan.FromSeconds(seconds);
        }

        if (resp.Headers.RetryAfter?.Date is { } date)
        {
            var diff = date - DateTimeOffset.UtcNow;
            if (diff.TotalSeconds > 0)
            {
                return TimeSpan.FromSeconds(Math.Clamp(diff.TotalSeconds, 1, 30));
            }
        }

        return TimeSpan.FromSeconds(Math.Min(30, 2 * Math.Pow(2, attempt)));
    }

    private async Task InvalidateTokenAsync(string baseUrl, string clientId, string clientSecret, string scope, CancellationToken ct)
    {
        var key = BuildTokenKey(baseUrl, clientId, clientSecret, scope);
        await _tokenLock.WaitAsync(ct);
        try
        {
            if (_cachedTokenKey == key)
            {
                _cachedToken = null;
                _cachedTokenKey = null;
                _cachedTokenExpiresAt = DateTimeOffset.MinValue;
            }
        }
        finally
        {
            _tokenLock.Release();
        }
    }

    private async Task<string> GetAccessTokenAsync(
        string baseUrl,
        string clientId,
        string clientSecret,
        string scope,
        bool forceRefresh,
        CancellationToken ct)
    {
        var key = BuildTokenKey(baseUrl, clientId, clientSecret, scope);
        await _tokenLock.WaitAsync(ct);
        try
        {
            if (!forceRefresh &&
                !string.IsNullOrWhiteSpace(_cachedToken) &&
                _cachedTokenKey == key &&
                DateTimeOffset.UtcNow < _cachedTokenExpiresAt)
            {
                return _cachedToken;
            }

            var http = _httpFactory.CreateClient("NinjaOne");
            var tokenUrl = $"{baseUrl}/ws/oauth/token";
            var form = new Dictionary<string, string>
            {
                ["grant_type"] = "client_credentials",
                ["client_id"] = clientId,
                ["client_secret"] = clientSecret,
                ["scope"] = scope
            };

            using var req = new HttpRequestMessage(HttpMethod.Post, tokenUrl)
            {
                Content = new FormUrlEncodedContent(form)
            };

            using var resp = await http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                throw new InvalidOperationException($"NinjaOne OAuth token request failed ({(int)resp.StatusCode}): {Truncate(body, 320)}");
            }

            using var doc = JsonDocument.Parse(body);
            if (!doc.RootElement.TryGetProperty("access_token", out var tokenProp) || string.IsNullOrWhiteSpace(tokenProp.GetString()))
            {
                throw new InvalidOperationException("NinjaOne OAuth response did not include an access_token.");
            }

            var expiresInSec = 3600;
            if (doc.RootElement.TryGetProperty("expires_in", out var expProp) && expProp.TryGetInt32(out var parsedExp) && parsedExp > 0)
            {
                expiresInSec = parsedExp;
            }

            var bufferSec = Math.Min(60, Math.Max(5, expiresInSec / 10));
            _cachedToken = tokenProp.GetString()!;
            _cachedTokenKey = key;
            _cachedTokenExpiresAt = DateTimeOffset.UtcNow.AddSeconds(Math.Max(15, expiresInSec - bufferSec));
            return _cachedToken;
        }
        finally
        {
            _tokenLock.Release();
        }
    }

    private static string BuildTokenKey(string baseUrl, string clientId, string clientSecret, string scope)
        => $"{baseUrl}|{clientId}|{clientSecret}|{scope}";

    private static NinjaAlert MapAlert(JsonElement el)
    {
        var createdIso = "";
        if (TryParseEpoch(el, "createTime", out var createdDto))
        {
            createdIso = createdDto.ToUniversalTime().ToString("O");
        }

        return new NinjaAlert
        {
            Uid = GetStr(el, "uid"),
            Severity = GetStr(el, "severity"),
            Priority = GetStr(el, "priority"),
            SourceType = GetStr(el, "sourceType"),
            ConditionName = GetStr(el, "conditionName"),
            Subject = GetStr(el, "subject"),
            Message = GetStr(el, "message"),
            CreatedAtIso = createdIso
        };
    }

    private static NinjaDevice MapDevice(JsonElement el, IReadOnlyDictionary<int, string> locationById)
    {
        var sysName = GetStr(el, "systemName");
        var dnsName = GetStr(el, "dnsName");
        var netbiosName = GetStr(el, "netbiosName");
        var displayName = GetStr(el, "displayName");

        var hostname = !string.IsNullOrWhiteSpace(sysName) ? sysName
            : !string.IsNullOrWhiteSpace(dnsName) ? dnsName
            : !string.IsNullOrWhiteSpace(netbiosName) ? netbiosName
            : displayName;
        hostname = hostname.Trim();
        if (hostname.Contains('.') && !IPAddress.TryParse(hostname, out _))
        {
            hostname = hostname.Split('.')[0];
        }

        var hasLastContact = TryParseEpoch(el, "lastContact", out var lastContactDto);
        var lastContact = hasLastContact ? lastContactDto.ToLocalTime().ToString("yyyy-MM-dd HH:mm") : "";
        var lastContactIso = hasLastContact ? lastContactDto.ToUniversalTime().ToString("O") : "";

        string status = "Unknown";
        if (el.TryGetProperty("offline", out var offProp) && (offProp.ValueKind == JsonValueKind.True || offProp.ValueKind == JsonValueKind.False))
        {
            bool offline = offProp.ValueKind == JsonValueKind.True;
            if (!offline)
            {
                status = "Online";
            }
            else if (hasLastContact && (DateTimeOffset.UtcNow - lastContactDto).TotalDays > 30)
            {
                status = "Stale";
            }
            else
            {
                status = "Offline";
            }
        }
        else if (hasLastContact)
        {
            var age = DateTimeOffset.UtcNow - lastContactDto;
            status = age.TotalMinutes <= 45 ? "Online" : age.TotalDays <= 30 ? "Offline" : "Stale";
        }

        string locationTag = "";
        string policy = "";
        string roleName = "";
        if (el.TryGetProperty("references", out var refs) && refs.ValueKind == JsonValueKind.Object)
        {
            if (refs.TryGetProperty("location", out var refLoc) && refLoc.ValueKind == JsonValueKind.Object)
            {
                locationTag = GetStr(refLoc, "name").Trim();
            }
            if (refs.TryGetProperty("policy", out var refPol) && refPol.ValueKind == JsonValueKind.Object)
            {
                policy = GetStr(refPol, "name").Trim();
            }
            if (string.IsNullOrWhiteSpace(policy) && refs.TryGetProperty("rolePolicy", out var refRolePol) && refRolePol.ValueKind == JsonValueKind.Object)
            {
                policy = GetStr(refRolePol, "name").Trim();
            }
            if (refs.TryGetProperty("role", out var refRole) && refRole.ValueKind == JsonValueKind.Object)
            {
                roleName = GetStr(refRole, "name").Trim();
            }
        }

        if (string.IsNullOrWhiteSpace(locationTag) &&
            el.TryGetProperty("locationId", out var locIdProp) &&
            locIdProp.TryGetInt32(out var locIdVal) &&
            locationById.TryGetValue(locIdVal, out var locName))
        {
            locationTag = locName;
        }

        string manufacturer = "", model = "", serial = "", domain = "", chassisType = "";
        long systemTotalMemBytes = 0;
        if (el.TryGetProperty("system", out var sysObj) && sysObj.ValueKind == JsonValueKind.Object)
        {
            manufacturer = GetStr(sysObj, "manufacturer");
            model = GetStr(sysObj, "model");
            domain = GetStr(sysObj, "domain");
            chassisType = GetStr(sysObj, "chassisType");
            serial = PickValidSerial(
                GetStr(sysObj, "biosSerialNumber"),
                GetStr(sysObj, "serialNumber"),
                GetStr(sysObj, "assetSerialNumber"));
            if (sysObj.TryGetProperty("totalPhysicalMemory", out var tmProp) && tmProp.TryGetInt64(out var tmVal) && tmVal > 0)
            {
                systemTotalMemBytes = tmVal;
            }
        }

        string osName = "", osReleaseId = "", lastBootTime = "";
        bool needsReboot = false;
        if (el.TryGetProperty("os", out var osObj) && osObj.ValueKind == JsonValueKind.Object)
        {
            osName = GetStr(osObj, "name");
            osReleaseId = GetStr(osObj, "releaseId");
            needsReboot = osObj.TryGetProperty("needsReboot", out var nrProp) && nrProp.ValueKind == JsonValueKind.True;
            if (TryParseEpoch(osObj, "lastBootTime", out var bootDto))
            {
                lastBootTime = bootDto.ToLocalTime().ToString("yyyy-MM-dd HH:mm");
            }
        }

        string maintenanceStatus = "";
        if (el.TryGetProperty("maintenance", out var maintObj) && maintObj.ValueKind == JsonValueKind.Object)
        {
            maintenanceStatus = GetStr(maintObj, "status");
        }

        string nodeClass = GetStr(el, "nodeClass");
        string agentType = ClassifyAgentType(nodeClass);
        string deviceType = !string.IsNullOrWhiteSpace(roleName)
            ? roleName
            : FormatDeviceType(nodeClass, chassisType);

        string ip = PickBestIpv4(el);
        string publicIp = GetStr(el, "publicIP");
        string mac = PickFirstMac(el);

        string cpu = "";
        if (el.TryGetProperty("processors", out var procs) && procs.ValueKind == JsonValueKind.Array)
        {
            foreach (var p in procs.EnumerateArray())
            {
                var rawCpu = GetStr(p, "name");
                if (!string.IsNullOrWhiteSpace(rawCpu) && !rawCpu.Equals("Unknown", StringComparison.OrdinalIgnoreCase))
                {
                    cpu = Regex.Replace(rawCpu.Split(',')[0].Trim(), @"\s+", " ");
                    break;
                }
            }
        }

        long ramBytes = 0;
        if (el.TryGetProperty("memory", out var mem) && mem.ValueKind == JsonValueKind.Object &&
            mem.TryGetProperty("capacity", out var cap) && cap.TryGetDouble(out var bytes) && bytes > 0)
        {
            ramBytes = (long)bytes;
        }
        else if (systemTotalMemBytes > 0)
        {
            ramBytes = systemTotalMemBytes;
        }
        string ramGb = FormatRamBytes(ramBytes);

        var (diskSummary, diskPct) = ParsePrimaryVolume(el);

        string id = el.TryGetProperty("id", out var idEl) && idEl.ValueKind != JsonValueKind.Null
            ? idEl.GetRawText().Trim('"')
            : "";

        return new NinjaDevice
        {
            Hostname = hostname,
            DisplayName = string.IsNullOrWhiteSpace(displayName) ? hostname : displayName,
            LastLoggedInUser = GetStr(el, "lastLoggedInUser"),
            Status = status,
            DeviceType = deviceType,
            AgentType = agentType,
            Policy = policy,
            Manufacturer = manufacturer,
            Model = model,
            SerialNumber = serial,
            OsName = osName,
            OsReleaseId = osReleaseId,
            NeedsReboot = needsReboot,
            MaintenanceStatus = maintenanceStatus,
            Domain = domain,
            IpAddress = ip,
            PublicIp = publicIp,
            MacAddress = mac,
            Cpu = cpu,
            RamGb = ramGb,
            DiskSummary = diskSummary,
            DiskUsagePct = diskPct,
            LocationTag = locationTag,
            LastContact = lastContact,
            LastContactIso = lastContactIso,
            LastBootTime = lastBootTime,
            NinjaDeviceId = id
        };
    }

    private static string ClassifyAgentType(string nodeClass)
    {
        if (string.IsNullOrWhiteSpace(nodeClass)) return "Agent";
        var upper = nodeClass.ToUpperInvariant();
        if (upper is "APPLE_IOS" or "APPLE_IPADOS" or "ANDROID" or "AOSP")
            return "Mobile Device";
        if (upper.StartsWith("NMS_", StringComparison.Ordinal) ||
            upper is "CLOUD_MONITOR_TARGET" or "UNMANAGED_DEVICE")
            return "Network / Unmanaged";
        return "Agent";
    }

    private static string FormatDeviceType(string nodeClass, string chassisType)
    {
        var isLaptop = !string.IsNullOrWhiteSpace(chassisType) &&
            LaptopChassisTokens.Any(t => chassisType.Contains(t, StringComparison.OrdinalIgnoreCase));

        return (nodeClass ?? "").ToUpperInvariant() switch
        {
            "WINDOWS_WORKSTATION" => isLaptop ? "Windows Laptop" : "Windows Desktop",
            "WINDOWS_SERVER" => "Windows Server",
            "MAC" => isLaptop ? "Mac Laptop" : "Mac",
            "MAC_SERVER" => "Mac Server",
            "LINUX_WORKSTATION" => isLaptop ? "Linux Laptop" : "Linux Workstation",
            "LINUX_SERVER" => "Linux Server",
            "APPLE_IPADOS" => "Apple iPad",
            "APPLE_IOS" => "Apple iPhone",
            "ANDROID" or "AOSP" => "Android",
            "CHROMEOS" => "ChromeOS",
            "NMS_PRINTER" => "Printer",
            "NMS_SWITCH" => "Network Switch",
            "NMS_ROUTER" => "Router",
            "NMS_FIREWALL" => "Firewall",
            "NMS_WAP" => "Access Point",
            "NMS_PHONE" => "Desk Phone",
            "NMS_SCANNER" => "Scanner",
            "" => "Workstation",
            _ => nodeClass!.Replace('_', ' ')
        };
    }

    private static string PickValidSerial(params string[] candidates)
    {
        foreach (var c in candidates)
        {
            var trimmed = c?.Trim() ?? "";
            if (!string.IsNullOrWhiteSpace(trimmed) && !PlaceholderSerials.Contains(trimmed))
                return trimmed;
        }
        return "";
    }

    private static string PickBestIpv4(JsonElement el)
    {
        if (!el.TryGetProperty("ipAddresses", out var ips) || ips.ValueKind != JsonValueKind.Array)
            return "";

        string fallback = "";
        foreach (var ipEl in ips.EnumerateArray())
        {
            var s = ipEl.ValueKind == JsonValueKind.String ? ipEl.GetString()?.Trim() : "";
            if (string.IsNullOrWhiteSpace(s) || s.Contains(':')) continue;
            if (!IPAddress.TryParse(s, out _)) continue;
            if (s.StartsWith("127.", StringComparison.Ordinal) || s.StartsWith("169.254.", StringComparison.Ordinal))
            {
                if (string.IsNullOrEmpty(fallback)) fallback = s;
                continue;
            }
            return s;
        }
        return fallback;
    }

    private static string PickFirstMac(JsonElement el)
    {
        if (!el.TryGetProperty("macAddresses", out var macs) || macs.ValueKind != JsonValueKind.Array)
            return "";

        foreach (var m in macs.EnumerateArray())
        {
            var s = m.ValueKind == JsonValueKind.String ? m.GetString()?.Trim() : "";
            if (!string.IsNullOrWhiteSpace(s)) return s;
        }
        return "";
    }

    private static string FormatRamBytes(long bytes)
    {
        if (bytes <= 0) return "";
        double gb = bytes / 1073741824.0;
        int[] std = [4, 6, 8, 12, 16, 24, 32, 40, 48, 64, 96, 128, 256, 512];
        foreach (var s in std)
        {
            if (Math.Abs(gb - s) <= Math.Max(0.75, s * 0.06))
                return $"{s} GB";
        }
        return $"{Math.Round(gb, 1)} GB";
    }

    private static (string Summary, int? Pct) ParsePrimaryVolume(JsonElement el)
    {
        if (!el.TryGetProperty("volumes", out var vols) || vols.ValueKind != JsonValueKind.Array)
            return ("", null);

        JsonElement? best = null;
        double bestCap = -1;
        bool bestIsC = false;

        foreach (var v in vols.EnumerateArray())
        {
            if (v.ValueKind != JsonValueKind.Object) continue;
            if (!v.TryGetProperty("capacity", out var capProp) || !capProp.TryGetDouble(out var cap) || cap <= 0)
                continue;

            var letter = GetStr(v, "driveLetter").Trim();
            bool isC = letter.Equals("C:", StringComparison.OrdinalIgnoreCase) || letter.Equals("C", StringComparison.OrdinalIgnoreCase);

            if (isC && !bestIsC)
            {
                best = v;
                bestCap = cap;
                bestIsC = true;
            }
            else if (isC == bestIsC && cap > bestCap)
            {
                best = v;
                bestCap = cap;
            }
        }

        if (best is null) return ("", null);

        var chosen = best.Value;
        double capacity = chosen.TryGetProperty("capacity", out var cp) && cp.TryGetDouble(out var cVal) ? cVal : 0;
        if (capacity <= 0) return ("", null);

        int? usedPct = null;
        if (chosen.TryGetProperty("freeSpace", out var fp) && fp.TryGetDouble(out var freeSpace))
        {
            var rawPct = ((capacity - freeSpace) / capacity) * 100.0;
            usedPct = (int)Math.Clamp(Math.Round(rawPct), 0, 100);
        }

        var driveLetter = GetStr(chosen, "driveLetter").Trim();
        var name = GetStr(chosen, "name").Trim();
        var label = !string.IsNullOrWhiteSpace(driveLetter)
            ? (driveLetter.EndsWith(':') ? driveLetter : driveLetter + ":")
            : (!string.IsNullOrWhiteSpace(name) ? name : "Disk");

        var capText = FormatCapacity(capacity);
        return usedPct.HasValue
            ? ($"{label} {capText} ({usedPct.Value}% used)", usedPct)
            : ($"{label} {capText}", null);
    }

    private static string FormatCapacity(double bytes)
    {
        const double GiB = 1073741824.0;
        const double TiB = GiB * 1024.0;
        if (bytes >= TiB * 0.95) return $"{bytes / TiB:0.0} TB";
        return $"{Math.Round(bytes / GiB)} GB";
    }

    private static bool TryParseEpoch(JsonElement parent, string prop, out DateTimeOffset dto)
    {
        dto = default;
        if (parent.ValueKind != JsonValueKind.Object || !parent.TryGetProperty(prop, out var el))
            return false;
        if (el.ValueKind != JsonValueKind.Number || !el.TryGetDouble(out var raw) || raw <= 0)
            return false;

        // NinjaOne normally sends epoch seconds (sometimes fractional), guard against ms timestamps.
        if (raw > 1e11) raw /= 1000.0;
        dto = DateTimeOffset.FromUnixTimeMilliseconds((long)Math.Round(raw * 1000.0));
        return true;
    }

    private static string GetStr(JsonElement parent, string prop)
        => parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString() ?? ""
            : "";

    private static string Truncate(string s, int max)
        => string.IsNullOrEmpty(s) || s.Length <= max ? s : s[..max] + "...";
}
