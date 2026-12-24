using System.Text.Json;
using Microsoft.Extensions.FileProviders;
using CampusMap.Models;
using CampusMap.Services;

var builder = WebApplication.CreateBuilder(args);

builder.Services.ConfigureHttpJsonOptions(opts =>
{
    opts.SerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
    opts.SerializerOptions.PropertyNameCaseInsensitive = true;
});

builder.Services.AddSingleton(sp => new DataStore(builder.Environment.ContentRootPath));
builder.Services.AddHttpClient<NinjaApiClient>();

var app = builder.Build();

var store = app.Services.GetRequiredService<DataStore>();

app.UseDefaultFiles();
app.UseStaticFiles();
app.UseStaticFiles(new StaticFileOptions
{
    FileProvider = new PhysicalFileProvider(store.UploadsDir),
    RequestPath = "/uploads"
});

// Health & full snapshot
app.MapGet("/api/health", () => Results.Ok(new { status = "ok", app = "Campus Workstation Map", utc = DateTime.UtcNow }));

app.MapGet("/api/snapshot", async (DataStore ds) => Results.Ok(await ds.GetSnapshotAsync()));

app.MapPut("/api/campus", async (CampusData campus, DataStore ds) =>
{
    var saved = await ds.SaveCampusAsync(campus);
    return Results.Ok(saved);
});

// NinjaOne CSV import (supports multipart file upload OR raw text/CSV body)
app.MapPost("/api/import/ninja-csv", async (HttpRequest req, DataStore ds) =>
{
    bool replaceAll = req.Query["mode"].ToString().Equals("replace", StringComparison.OrdinalIgnoreCase);
    bool autoPlace = !req.Query["autoPlace"].ToString().Equals("false", StringComparison.OrdinalIgnoreCase);

    string csvText = await ReadUploadedTextAsync(req);
    if (string.IsNullOrWhiteSpace(csvText))
        return Results.BadRequest(new { error = "Empty CSV upload." });

    var (devices, headers, warnings) = CsvParser.ParseNinjaCsv(csvText);
    var result = await ds.UpsertNinjaDevicesAsync(devices, replaceAll, autoPlace, headers, warnings);
    return Results.Ok(result);
});

// Active Directory CSV or JSON import
app.MapPost("/api/import/ad", async (HttpRequest req, DataStore ds) =>
{
    bool replaceAll = req.Query["mode"].ToString().Equals("replace", StringComparison.OrdinalIgnoreCase);
    string payload = await ReadUploadedTextAsync(req);
    if (string.IsNullOrWhiteSpace(payload))
        return Results.BadRequest(new { error = "Empty Active Directory payload." });

    var (users, headers, warnings) = CsvParser.ParseAdPayload(payload);
    var result = await ds.UpsertAdUsersAsync(users, replaceAll, headers, warnings);
    return Results.Ok(result);
});

// NinjaOne Live API v2 configuration & sync
app.MapGet("/api/ninja/config", async (DataStore ds) =>
{
    var snap = await ds.GetSnapshotAsync();
    return Results.Ok(snap.NinjaConfig);
});

app.MapPut("/api/ninja/config", async (NinjaApiConfigDto dto, DataStore ds) =>
{
    var saved = await ds.SaveNinjaConfigAsync(dto);
    return Results.Ok(saved);
});

app.MapPost("/api/ninja/sync", async (HttpRequest req, DataStore ds, NinjaApiClient client, CancellationToken ct) =>
{
    bool replaceAll = req.Query["mode"].ToString().Equals("replace", StringComparison.OrdinalIgnoreCase);
    bool autoPlace = !req.Query["autoPlace"].ToString().Equals("false", StringComparison.OrdinalIgnoreCase);
    try
    {
        var cfg = await ds.GetNinjaConfigInternalAsync();
        var devices = await client.FetchDevicesAsync(cfg, ct);
        var result = await ds.UpsertNinjaDevicesAsync(devices, replaceAll, autoPlace, ["NinjaOne API v2"], []);
        await ds.UpdateNinjaSyncStampAsync(result.TotalCount);
        return Results.Ok(result);
    }
    catch (Exception ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

// Floor plan tracing image upload
app.MapPost("/api/uploads/tracing", async (HttpRequest req, DataStore ds) =>
{
    if (!req.HasFormContentType)
        return Results.BadRequest(new { error = "Expected multipart/form-data with an image file." });

    var form = await req.ReadFormAsync();
    var file = form.Files.GetFile("file") ?? form.Files.FirstOrDefault();
    if (file == null || file.Length == 0)
        return Results.BadRequest(new { error = "No file uploaded." });

    if (file.Length > 15 * 1024 * 1024)
        return Results.BadRequest(new { error = "Image exceeds 15 MB limit." });

    var ext = Path.GetExtension(file.FileName).ToLowerInvariant();
    var allowed = new HashSet<string> { ".png", ".jpg", ".jpeg", ".webp", ".gif" };
    if (!allowed.Contains(ext))
        return Results.BadRequest(new { error = "Supported formats: PNG, JPG, WebP, GIF." });

    var safeName = $"trace-{DateTime.UtcNow:yyyyMMddHHmmss}-{Guid.NewGuid():N}"[..32] + ext;
    var destPath = Path.Combine(ds.UploadsDir, safeName);

    await using var fs = File.Create(destPath);
    await file.CopyToAsync(fs);

    return Results.Ok(new
    {
        url = $"/uploads/{safeName}",
        fileName = file.FileName
    });
});

// Backup / Restore / Clear stations
app.MapGet("/api/backup", async (DataStore ds) => Results.Ok(await ds.GetSnapshotAsync()));

app.MapPost("/api/restore", async (DirectorySnapshot snapshot, DataStore ds) =>
{
    await ds.RestoreSnapshotAsync(snapshot);
    return Results.Ok(await ds.GetSnapshotAsync());
});

app.MapPost("/api/clear-stations", async (DataStore ds) =>
{
    await ds.ClearStationsOnlyAsync();
    return Results.Ok(await ds.GetSnapshotAsync());
});

app.MapPost("/api/reset-campus", async (DataStore ds) =>
{
    await ds.ResetCampusShellsAsync();
    return Results.Ok(await ds.GetSnapshotAsync());
});

var configuredUrls = Environment.GetEnvironmentVariable("ASPNETCORE_URLS");
if (string.IsNullOrWhiteSpace(configuredUrls) && !args.Any(a => a.StartsWith("--urls", StringComparison.OrdinalIgnoreCase)))
{
    app.Urls.Add("http://localhost:5150");
}

Console.WriteLine("============================================================");
Console.WriteLine("  Interactive 2.5D Workstation & User Map");
Console.WriteLine("  Open in browser: http://localhost:5150");
Console.WriteLine("  LAN sharing: set ASPNETCORE_URLS=http://0.0.0.0:5150");
Console.WriteLine("============================================================");

app.Run();

static async Task<string> ReadUploadedTextAsync(HttpRequest req)
{
    if (req.HasFormContentType)
    {
        var form = await req.ReadFormAsync();
        var file = form.Files.GetFile("file") ?? form.Files.FirstOrDefault();
        if (file != null)
        {
            using var reader = new StreamReader(file.OpenReadStream());
            return await reader.ReadToEndAsync();
        }
        if (form.TryGetValue("text", out var txt)) return txt.ToString();
        return "";
    }

    using var sr = new StreamReader(req.Body);
    return await sr.ReadToEndAsync();
}
