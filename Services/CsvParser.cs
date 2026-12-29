using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using CampusMap.Models;

namespace CampusMap.Services;

public static class CsvParser
{
    private static readonly Regex VolumeCapRegex = new(@"Capacity:\s*""[^""]*\(([^)]+)\)""", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex VolumePctRegex = new(@"Usage\s*%:\s*""(\d+)%""", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    public static List<Dictionary<string, string>> ParseCsv(string content, out List<string> headers)
    {
        headers = [];
        var rows = new List<Dictionary<string, string>>();
        if (string.IsNullOrWhiteSpace(content)) return rows;

        if (content[0] == '\uFEFF') content = content[1..];

        var rawRows = ParseRawRows(content);
        if (rawRows.Count == 0) return rows;

        headers = rawRows[0].Select(h => h.Trim()).ToList();
        for (int r = 1; r < rawRows.Count; r++)
        {
            var raw = rawRows[r];
            if (raw.All(string.IsNullOrWhiteSpace)) continue;

            var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int c = 0; c < headers.Count; c++)
            {
                var key = headers[c];
                if (string.IsNullOrWhiteSpace(key)) continue;
                var val = c < raw.Count ? raw[c].Trim() : "";
                dict[key] = val;
            }
            rows.Add(dict);
        }

        return rows;
    }

    private static List<List<string>> ParseRawRows(string text)
    {
        var result = new List<List<string>>();
        var row = new List<string>();
        var field = new StringBuilder();
        bool inQuotes = false;

        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            if (inQuotes)
            {
                if (ch == '"')
                {
                    if (i + 1 < text.Length && text[i + 1] == '"')
                    {
                        field.Append('"');
                        i++;
                    }
                    else
                    {
                        inQuotes = false;
                    }
                }
                else
                {
                    field.Append(ch);
                }
            }
            else
            {
                if (ch == '"')
                {
                    inQuotes = true;
                }
                else if (ch == ',')
                {
                    row.Add(field.ToString());
                    field.Clear();
                }
                else if (ch == '\r')
                {
                    if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                    row.Add(field.ToString());
                    field.Clear();
                    result.Add(row);
                    row = [];
                }
                else if (ch == '\n')
                {
                    row.Add(field.ToString());
                    field.Clear();
                    result.Add(row);
                    row = [];
                }
                else
                {
                    field.Append(ch);
                }
            }
        }

        if (field.Length > 0 || row.Count > 0)
        {
            row.Add(field.ToString());
            result.Add(row);
        }

        return result;
    }

    private static string Pick(Dictionary<string, string> row, params string[] candidates)
    {
        foreach (var c in candidates)
        {
            if (row.TryGetValue(c, out var exact) && !string.IsNullOrWhiteSpace(exact))
                return exact.Trim();
        }

        var normalizedMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var kv in row)
        {
            var norm = NormalizeKey(kv.Key);
            if (!normalizedMap.ContainsKey(norm))
                normalizedMap[norm] = kv.Value;
        }

        foreach (var c in candidates)
        {
            var norm = NormalizeKey(c);
            if (normalizedMap.TryGetValue(norm, out var val) && !string.IsNullOrWhiteSpace(val))
                return val.Trim();
        }

        return "";
    }

    private static string NormalizeKey(string k)
    {
        var sb = new StringBuilder(k.Length);
        foreach (var ch in k)
        {
            if (char.IsLetterOrDigit(ch)) sb.Append(char.ToLowerInvariant(ch));
        }
        return sb.ToString();
    }

    public static (List<NinjaDevice> Devices, List<string> Headers, List<string> Warnings) ParseNinjaCsv(string csv)
    {
        var rows = ParseCsv(csv, out var headers);
        var devices = new List<NinjaDevice>();
        var warnings = new List<string>();

        if (rows.Count == 0)
        {
            warnings.Add("No data rows found in CSV.");
            return (devices, headers, warnings);
        }

        // Determine export reference timestamp (max Last Online ISO timestamp) so Online/Offline/Stale
        // is accurately inferred even when NinjaOne's Devices export omits an explicit Status column.
        DateTimeOffset? maxSeen = null;
        foreach (var row in rows)
        {
            var iso = Pick(row, "Last Online", "Last Contact", "Last Update");
            if (DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var dt))
            {
                if (!maxSeen.HasValue || dt > maxSeen.Value) maxSeen = dt;
            }
        }
        var referenceTime = maxSeen ?? DateTimeOffset.UtcNow;

        int skipped = 0;

        foreach (var row in rows)
        {
            var hostname = Pick(row,
                "System Name", "Hostname", "Computer Name", "Device Name", "DNS Name", "Display Name", "Name", "Node Name", "Machine Name");

            if (string.IsNullOrWhiteSpace(hostname))
            {
                skipped++;
                continue;
            }

            var shortHost = hostname.Contains('.') && !System.Net.IPAddress.TryParse(hostname, out _)
                ? hostname.Split('.')[0]
                : hostname;

            var lastOnlineIso = Pick(row, "Last Online", "Last Contact");
            var lastOnlineFmt = Pick(row, "Last Online_formatted", "Last Contact", "Last Seen", "Last Online", "Last Update_formatted");

            var statusRaw = Pick(row, "Status", "Online", "Offline", "Connection Status", "State");
            bool hasSeenDt = DateTimeOffset.TryParse(lastOnlineIso, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var seenDt);
            string status = "Unknown";
            if (!string.IsNullOrWhiteSpace(statusRaw))
            {
                var lower = statusRaw.ToLowerInvariant();
                if (lower is "online" or "up" or "active" or "connected") status = "Online";
                else if (lower is "offline" or "down" or "disconnected") status = "Offline";
                else if (row.Keys.Any(k => NormalizeKey(k) == "offline"))
                    status = lower is "true" or "yes" or "1" ? "Offline" : "Online";
                else if (row.Keys.Any(k => NormalizeKey(k) == "online"))
                    status = lower is "true" or "yes" or "1" ? "Online" : "Offline";

                if (status == "Offline" && hasSeenDt && (referenceTime - seenDt).TotalDays > 30)
                {
                    status = "Stale";
                }
            }
            else if (hasSeenDt)
            {
                var age = referenceTime - seenDt;
                if (age.TotalMinutes <= 45) status = "Online";
                else if (age.TotalDays <= 30) status = "Offline";
                else status = "Stale";
            }

            var ramGib = Pick(row, "Memory Capacity GiB", "RAM (GB)", "Memory (GB)");
            var ramRaw = !string.IsNullOrWhiteSpace(ramGib)
                ? ramGib
                : Pick(row, "Memory Capacity", "RAM", "Memory", "Total Memory", "Physical Memory");
            var ramGb = NormalizeRam(ramRaw);

            var ipv4Raw = Pick(row, "IPv4 Addresses", "IP Address", "Last IP", "Private IP", "Local IP", "IPv4", "IP Addresses", "IP");
            var cleanIp = PickBestIpv4(ipv4Raw);

            var osName = Pick(row, "OS Name", "OS", "Operating System", "OS Version");
            var osRel = Pick(row, "OS Release Id");
            var cpuRaw = Pick(row, "Processors Name", "Processor", "CPU", "Processor Name");
            var cleanCpu = CleanCpu(cpuRaw);

            var (diskSummary, diskPct) = ParseVolume(Pick(row, "Volumes"));

            var serial = Pick(row, "BIOS Serial Number", "Serial Number", "Serial", "Service Tag");
            if (serial.Equals("Default string", StringComparison.OrdinalIgnoreCase) ||
                serial.Equals("To Be Filled By O.E.M.", StringComparison.OrdinalIgnoreCase) ||
                serial.Equals("None", StringComparison.OrdinalIgnoreCase))
            {
                var altSerial = Pick(row, "Serial Number", "BIOS Serial Number");
                if (!altSerial.Equals(serial, StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(altSerial))
                    serial = altSerial;
            }

            var dev = new NinjaDevice
            {
                Hostname = shortHost.Trim(),
                DisplayName = Pick(row, "Display Name", "Friendly Name", "Alias", "Name"),
                LastLoggedInUser = Pick(row, "Last Login", "Last LoggedIn User", "Last Logged On User", "Last Logged-In User", "Logged In User", "Current User", "Last User", "Username", "Primary User"),
                Status = status,
                DeviceType = Pick(row, "Device Role", "Role", "Device Type", "Node Class", "Chassis Type"),
                AgentType = Pick(row, "Type") is { Length: > 0 } tp ? tp : "Agent",
                Policy = Pick(row, "Policy"),
                Manufacturer = Pick(row, "Device Make", "Manufacturer", "System Manufacturer", "Make", "Vendor"),
                Model = Pick(row, "Device Model", "Model", "System Model", "Product Name"),
                SerialNumber = serial,
                OsName = osName,
                OsReleaseId = osRel,
                Domain = Pick(row, "Domain"),
                IpAddress = cleanIp,
                PublicIp = Pick(row, "Public IP"),
                MacAddress = PickFirstToken(Pick(row, "MAC Addresses", "MAC Address")),
                Cpu = cleanCpu,
                RamGb = ramGb,
                DiskSummary = diskSummary,
                DiskUsagePct = diskPct,
                WifiSsid = Pick(row, "Wireless SSID Name"),
                LocationTag = Pick(row, "Location", "Site", "Department", "Group"),
                LastContact = lastOnlineFmt,
                LastContactIso = lastOnlineIso,
                LastBootTime = Pick(row, "Last Boot Time_formatted", "Last Boot Time"),
                OsInstallDate = Pick(row, "OS Install Date_formatted", "OS Install Date"),
                NinjaDeviceId = Pick(row, "Id", "ID", "Device ID", "Ninja ID", "Node ID")
            };

            if (string.IsNullOrWhiteSpace(dev.DisplayName)) dev.DisplayName = dev.Hostname;
            if (string.IsNullOrWhiteSpace(dev.DeviceType)) dev.DeviceType = "Workstation";

            devices.Add(dev);
        }

        if (skipped > 0)
            warnings.Add($"Skipped {skipped} row(s) missing a System Name / Hostname column.");

        return (devices, headers, warnings);
    }

    private static string PickBestIpv4(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "";
        var parts = raw.Split([',', ';', '|', ' '], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        string fallback = "";
        foreach (var p in parts)
        {
            if (p.Contains(':')) continue;
            if (!System.Net.IPAddress.TryParse(p, out _)) continue;
            if (p.StartsWith("127.") || p.StartsWith("169.254."))
            {
                if (string.IsNullOrEmpty(fallback)) fallback = p;
                continue;
            }
            return p;
        }
        return fallback;
    }

    private static string PickFirstToken(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "";
        return raw.Split([',', ';'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).FirstOrDefault() ?? "";
    }

    private static string CleanCpu(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw) || raw.Equals("Unknown", StringComparison.OrdinalIgnoreCase)) return "";
        // Collapse repeated multi-socket strings like "Xeon...,Xeon..."
        var first = raw.Split(',')[0].Trim();
        return Regex.Replace(first, @"\s+", " ");
    }

    private static (string Summary, int? Pct) ParseVolume(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return ("", null);
        var capMatch = VolumeCapRegex.Match(raw);
        var pctMatch = VolumePctRegex.Match(raw);
        string cap = capMatch.Success ? capMatch.Groups[1].Value.Trim() : "";
        int? pct = pctMatch.Success && int.TryParse(pctMatch.Groups[1].Value, out var n) ? n : null;
        if (!string.IsNullOrEmpty(cap) && pct.HasValue)
            return ($"C: {cap} ({pct}% used)", pct);
        if (!string.IsNullOrEmpty(cap))
            return ($"C: {cap}", null);
        return ("", pct);
    }

    private static string NormalizeRam(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "";
        if (raw.Contains("GB", StringComparison.OrdinalIgnoreCase)) return raw.Trim();
        if (double.TryParse(raw.Replace(",", ""), NumberStyles.Any, CultureInfo.InvariantCulture, out var num))
        {
            if (num <= 0) return "";
            double gb = num > 1_000_000_000 ? num / 1073741824.0 : (num > 1024 ? num / 1024.0 : num);
            // Round standard RAM capacities (e.g., 15.81 -> 16 GB, 31.69 -> 32 GB, 7.80 -> 8 GB)
            int[] std = [4, 6, 8, 12, 16, 24, 32, 40, 48, 64, 96, 128, 256];
            foreach (var s in std)
            {
                if (Math.Abs(gb - s) <= Math.Max(0.75, s * 0.06))
                    return $"{s} GB";
            }
            return $"{Math.Round(gb, 1)} GB";
        }
        return raw.Trim();
    }

    public static (List<AdUser> Users, List<string> Headers, List<string> Warnings) ParseAdPayload(string content)
    {
        var trimmed = content.Trim();
        var warnings = new List<string>();

        if (trimmed.StartsWith('[') || trimmed.StartsWith('{'))
        {
            return ParseAdJson(trimmed);
        }

        var rows = ParseCsv(content, out var headers);
        var users = new List<AdUser>();
        int skipped = 0;

        foreach (var row in rows)
        {
            var sam = Pick(row, "SamAccountName", "sAMAccountName", "Username", "AccountName", "LogonName", "User");
            var upn = Pick(row, "UserPrincipalName", "UPN");
            var display = Pick(row, "DisplayName", "Name", "FullName", "CN");

            if (string.IsNullOrWhiteSpace(sam) && string.IsNullOrWhiteSpace(upn) && string.IsNullOrWhiteSpace(display))
            {
                skipped++;
                continue;
            }

            if (string.IsNullOrWhiteSpace(sam) && !string.IsNullOrWhiteSpace(upn) && upn.Contains('@'))
                sam = upn.Split('@')[0];

            var enabledStr = Pick(row, "Enabled", "Active", "Status");
            bool enabled = true;
            if (!string.IsNullOrWhiteSpace(enabledStr))
            {
                var l = enabledStr.ToLowerInvariant();
                enabled = l is not ("false" or "0" or "disabled" or "no");
            }

            users.Add(new AdUser
            {
                SamAccountName = sam,
                UserPrincipalName = upn,
                DisplayName = string.IsNullOrWhiteSpace(display) ? sam : display,
                Title = Pick(row, "Title", "JobTitle", "Position"),
                Department = Pick(row, "Department", "Dept", "Division"),
                Email = Pick(row, "Email", "EmailAddress", "Mail", "UserPrincipalName"),
                Phone = Pick(row, "Phone", "OfficePhone", "TelephoneNumber", "Telephone", "Mobile"),
                Extension = Pick(row, "Extension", "Ext", "IPPhone", "PhoneExtension"),
                Office = Pick(row, "Office", "PhysicalDeliveryOfficeName", "Location", "Building"),
                Manager = CleanLdapCn(Pick(row, "Manager", "ManagerName")),
                Enabled = enabled
            });
        }

        if (skipped > 0)
            warnings.Add($"Skipped {skipped} AD row(s) missing username/name.");

        return (users, headers, warnings);
    }

    private static (List<AdUser> Users, List<string> Headers, List<string> Warnings) ParseAdJson(string json)
    {
        var users = new List<AdUser>();
        var headers = new List<string>();
        var warnings = new List<string>();

        try
        {
            using var doc = JsonDocument.Parse(json);
            JsonElement arrayEl = doc.RootElement;
            if (arrayEl.ValueKind == JsonValueKind.Object)
            {
                if (arrayEl.TryGetProperty("users", out var uProp) && uProp.ValueKind == JsonValueKind.Array)
                    arrayEl = uProp;
                else if (arrayEl.TryGetProperty("Users", out var uProp2) && uProp2.ValueKind == JsonValueKind.Array)
                    arrayEl = uProp2;
                else
                {
                    var single = ExtractAdUserFromJson(arrayEl, headers);
                    if (single != null) users.Add(single);
                    return (users, headers, warnings);
                }
            }

            if (arrayEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in arrayEl.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object) continue;
                    var u = ExtractAdUserFromJson(item, headers);
                    if (u != null) users.Add(u);
                }
            }
        }
        catch (Exception ex)
        {
            warnings.Add($"Invalid JSON payload: {ex.Message}");
        }

        return (users, headers.Distinct(StringComparer.OrdinalIgnoreCase).ToList(), warnings);
    }

    private static AdUser? ExtractAdUserFromJson(JsonElement el, List<string> headers)
    {
        var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var prop in el.EnumerateObject())
        {
            headers.Add(prop.Name);
            dict[prop.Name] = prop.Value.ValueKind switch
            {
                JsonValueKind.String => prop.Value.GetString() ?? "",
                JsonValueKind.Number => prop.Value.GetRawText(),
                JsonValueKind.True => "true",
                JsonValueKind.False => "false",
                _ => ""
            };
        }

        var sam = Pick(dict, "SamAccountName", "Username", "AccountName");
        var upn = Pick(dict, "UserPrincipalName", "UPN");
        var display = Pick(dict, "DisplayName", "Name", "FullName");
        if (string.IsNullOrWhiteSpace(sam) && string.IsNullOrWhiteSpace(upn) && string.IsNullOrWhiteSpace(display))
            return null;

        if (string.IsNullOrWhiteSpace(sam) && upn.Contains('@'))
            sam = upn.Split('@')[0];

        var enabledRaw = Pick(dict, "Enabled", "Active");
        bool enabled = !enabledRaw.Equals("false", StringComparison.OrdinalIgnoreCase);

        return new AdUser
        {
            SamAccountName = sam,
            UserPrincipalName = upn,
            DisplayName = string.IsNullOrWhiteSpace(display) ? sam : display,
            Title = Pick(dict, "Title", "JobTitle"),
            Department = Pick(dict, "Department", "Dept"),
            Email = Pick(dict, "Email", "EmailAddress", "Mail", "UserPrincipalName"),
            Phone = Pick(dict, "Phone", "OfficePhone", "TelephoneNumber"),
            Extension = Pick(dict, "Extension", "Ext", "IPPhone"),
            Office = Pick(dict, "Office", "PhysicalDeliveryOfficeName", "Location"),
            Manager = CleanLdapCn(Pick(dict, "Manager", "ManagerName")),
            Enabled = enabled
        };
    }

    private static string CleanLdapCn(string val)
    {
        if (string.IsNullOrWhiteSpace(val)) return "";
        if (val.StartsWith("CN=", StringComparison.OrdinalIgnoreCase))
        {
            var comma = val.IndexOf(',');
            return comma > 3 ? val[3..comma].Trim() : val[3..].Trim();
        }
        return val.Trim();
    }
}
