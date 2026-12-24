using System.Net.Http.Headers;
using System.Text.Json;
using CampusMap.Models;

namespace CampusMap.Services;

public class NinjaApiClient
{
    private readonly HttpClient _http;

    public NinjaApiClient(HttpClient http)
    {
        _http = http;
        _http.Timeout = TimeSpan.FromSeconds(45);
    }

    public async Task<List<NinjaDevice>> FetchDevicesAsync(NinjaApiConfig config, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(config.BaseUrl) ||
            string.IsNullOrWhiteSpace(config.ClientId) ||
            string.IsNullOrWhiteSpace(config.ClientSecret))
        {
            throw new InvalidOperationException("NinjaOne API Base URL, Client ID, and Client Secret must be configured before syncing.");
        }

        var baseUrl = config.BaseUrl.TrimEnd('/');
        var token = await GetAccessTokenAsync(baseUrl, config.ClientId, config.ClientSecret, config.Scope, ct);

        var allDevices = new List<NinjaDevice>();
        int? after = null;
        const int pageSize = 500;

        for (int page = 0; page < 25; page++)
        {
            var url = $"{baseUrl}/v2/devices-detailed?pageSize={pageSize}" + (after.HasValue ? $"&after={after.Value}" : "");
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

            using var resp = await _http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                throw new InvalidOperationException($"NinjaOne API returned {(int)resp.StatusCode}: {body}");
            }

            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) break;

            int countInPage = 0;
            int? maxId = null;

            foreach (var el in doc.RootElement.EnumerateArray())
            {
                countInPage++;
                if (el.TryGetProperty("id", out var idProp) && idProp.TryGetInt32(out var idVal))
                {
                    maxId = idVal;
                }

                var dev = MapDevice(el);
                if (!string.IsNullOrWhiteSpace(dev.Hostname))
                    allDevices.Add(dev);
            }

            if (countInPage < pageSize || !maxId.HasValue) break;
            after = maxId;
        }

        return allDevices;
    }

    private async Task<string> GetAccessTokenAsync(string baseUrl, string clientId, string clientSecret, string scope, CancellationToken ct)
    {
        var tokenUrl = $"{baseUrl}/ws/oauth/token";
        var form = new Dictionary<string, string>
        {
            ["grant_type"] = "client_credentials",
            ["client_id"] = clientId,
            ["client_secret"] = clientSecret,
            ["scope"] = string.IsNullOrWhiteSpace(scope) ? "monitoring" : scope
        };

        using var req = new HttpRequestMessage(HttpMethod.Post, tokenUrl)
        {
            Content = new FormUrlEncodedContent(form)
        };

        using var resp = await _http.SendAsync(req, ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        if (!resp.IsSuccessStatusCode)
        {
            throw new InvalidOperationException($"NinjaOne OAuth token request failed ({(int)resp.StatusCode}): {body}");
        }

        using var doc = JsonDocument.Parse(body);
        if (!doc.RootElement.TryGetProperty("access_token", out var tokenProp) || string.IsNullOrWhiteSpace(tokenProp.GetString()))
        {
            throw new InvalidOperationException("NinjaOne OAuth response did not include an access_token.");
        }

        return tokenProp.GetString()!;
    }

    private static NinjaDevice MapDevice(JsonElement el)
    {
        static string GetStr(JsonElement parent, string prop)
            => parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String
                ? v.GetString() ?? ""
                : "";

        var sysName = GetStr(el, "systemName");
        var dnsName = GetStr(el, "dnsName");
        var hostname = !string.IsNullOrWhiteSpace(sysName) ? sysName : dnsName;
        if (hostname.Contains('.')) hostname = hostname.Split('.')[0];

        bool offline = el.TryGetProperty("offline", out var offProp) && offProp.ValueKind == JsonValueKind.True;
        string status = el.TryGetProperty("offline", out _) ? (offline ? "Offline" : "Online") : "Unknown";

        string manufacturer = "", model = "", serial = "";
        if (el.TryGetProperty("system", out var sysObj) && sysObj.ValueKind == JsonValueKind.Object)
        {
            manufacturer = GetStr(sysObj, "manufacturer");
            model = GetStr(sysObj, "model");
            serial = GetStr(sysObj, "biosSerialNumber");
            if (string.IsNullOrWhiteSpace(serial)) serial = GetStr(sysObj, "serialNumber");
        }

        string osName = "";
        if (el.TryGetProperty("os", out var osObj) && osObj.ValueKind == JsonValueKind.Object)
        {
            osName = GetStr(osObj, "name");
        }

        string ip = "";
        if (el.TryGetProperty("ipAddresses", out var ips) && ips.ValueKind == JsonValueKind.Array)
        {
            foreach (var ipEl in ips.EnumerateArray())
            {
                var s = ipEl.GetString();
                if (!string.IsNullOrWhiteSpace(s) && !s.StartsWith("127.") && !s.Contains(':'))
                {
                    ip = s;
                    break;
                }
            }
        }

        string cpu = "";
        if (el.TryGetProperty("processors", out var procs) && procs.ValueKind == JsonValueKind.Array)
        {
            foreach (var p in procs.EnumerateArray())
            {
                cpu = GetStr(p, "name");
                if (!string.IsNullOrWhiteSpace(cpu)) break;
            }
        }

        string ramGb = "";
        if (el.TryGetProperty("memory", out var mem) && mem.ValueKind == JsonValueKind.Object &&
            mem.TryGetProperty("capacity", out var cap) && cap.TryGetDouble(out var bytes) && bytes > 0)
        {
            ramGb = $"{Math.Round(bytes / 1073741824.0, 0)} GB";
        }

        string lastContact = "";
        if (el.TryGetProperty("lastContact", out var lc) && lc.TryGetDouble(out var epoch) && epoch > 0)
        {
            lastContact = DateTimeOffset.FromUnixTimeSeconds((long)epoch).ToLocalTime().ToString("yyyy-MM-dd HH:mm");
        }

        string id = el.TryGetProperty("id", out var idEl) ? idEl.GetRawText() : "";

        return new NinjaDevice
        {
            Hostname = hostname,
            DisplayName = string.IsNullOrWhiteSpace(GetStr(el, "displayName")) ? hostname : GetStr(el, "displayName"),
            LastLoggedInUser = GetStr(el, "lastLoggedInUser"),
            Status = status,
            DeviceType = GetStr(el, "nodeClass") is { Length: > 0 } nc ? nc : "Workstation",
            Manufacturer = manufacturer,
            Model = model,
            SerialNumber = serial,
            OsName = osName,
            IpAddress = ip,
            Cpu = cpu,
            RamGb = ramGb,
            LastContact = lastContact,
            NinjaDeviceId = id
        };
    }
}
