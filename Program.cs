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
builder.Services.AddHttpClient("NinjaOne", client => client.Timeout = TimeSpan.FromSeconds(45));
builder.Services.AddSingleton<NinjaApiClient>();
builder.Services.AddSingleton<EventHub>();
builder.Services.AddSingleton<NinjaSyncCoordinator>();
builder.Services.AddHostedService<NinjaPollingService>();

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

app.MapPut("/api/campus", async (CampusData? campus, DataStore ds) =>
{
    if (campus == null || campus.Buildings == null)
        return Results.BadRequest(new { error = "Invalid campus payload." });
    try
    {
        var saved = await ds.SaveCampusAsync(campus);
        return Results.Ok(saved);
    }
    catch (Exception ex)
    {
        return Results.Json(new { error = $"Failed to persist campus.json: {ex.Message}" }, statusCode: 500);
    }
});

// Real-time Server-Sent Events (SSE) stream for live NinjaOne updates
app.MapGet("/api/events", async (HttpContext ctx, EventHub hub, IHostApplicationLifetime lifetime) =>
{
    ctx.Response.Headers.ContentType = "text/event-stream";
    ctx.Response.Headers.CacheControl = "no-cache";
    ctx.Response.Headers["X-Accel-Buffering"] = "no";

    using var stopCts = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted, lifetime.ApplicationStopping);
    var ct = stopCts.Token;
    var (id, reader) = hub.Subscribe();
    try
    {
        await ctx.Response.WriteAsync("event: connected\ndata: {}\n\n", ct);
        await ctx.Response.Body.FlushAsync(ct);

        while (!ct.IsCancellationRequested)
        {
            using var pingCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            pingCts.CancelAfter(TimeSpan.FromSeconds(25));
            try
            {
                var (eventName, jsonData) = await reader.ReadAsync(pingCts.Token);
                await ctx.Response.WriteAsync($"event: {eventName}\ndata: {jsonData}\n\n", ct);
                await ctx.Response.Body.FlushAsync(ct);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                await ctx.Response.WriteAsync(": ping\n\n", ct);
                await ctx.Response.Body.FlushAsync(ct);
            }
        }
    }
    catch (OperationCanceledException)
    {
        // Client disconnected cleanly.
    }
    finally
    {
        hub.Unsubscribe(id);
    }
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

// NinjaOne Live API v2 configuration, diagnostics, status & sync
app.MapGet("/api/ninja/config", async (DataStore ds) =>
{
    var snap = await ds.GetSnapshotAsync();
    return Results.Ok(snap.NinjaConfig);
});

app.MapGet("/api/ninja/status", async (NinjaSyncCoordinator coordinator) =>
    Results.Ok(await coordinator.GetStatusAsync()));

app.MapPut("/api/ninja/config", async (NinjaApiConfigDto dto, DataStore ds, NinjaSyncCoordinator coordinator, EventHub events) =>
{
    try
    {
        var saved = await ds.SaveNinjaConfigAsync(dto);
        coordinator.NotifyConfigChanged();
        events.Publish("ninja-config", saved);
        return Results.Ok(saved);
    }
    catch (InvalidOperationException ex)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapPost("/api/ninja/test", async (HttpRequest req, DataStore ds, NinjaApiClient client, CancellationToken ct) =>
{
    try
    {
        var saved = await ds.GetNinjaConfigInternalAsync();
        NinjaApiConfigDto? body = null;
        if (req.ContentLength is > 0)
        {
            body = await req.ReadFromJsonAsync<NinjaApiConfigDto>(cancellationToken: ct);
        }

        NinjaApiConfig effective;
        if (body == null)
        {
            effective = saved;
        }
        else
        {
            var requestedBase = NinjaApiClient.NormalizeAndValidateBaseUrl(body.BaseUrl);
            var savedHost = NinjaApiClient.GetHostOrNull(saved.BaseUrl);
            var requestedHost = NinjaApiClient.GetHostOrNull(requestedBase);
            bool sameHost = savedHost != null && requestedHost != null && string.Equals(savedHost, requestedHost, StringComparison.OrdinalIgnoreCase);

            var secret = !string.IsNullOrWhiteSpace(body.ClientSecret)
                ? body.ClientSecret.Trim()
                : (sameHost ? saved.ClientSecret : "");

            effective = new NinjaApiConfig
            {
                BaseUrl = requestedBase,
                ClientId = string.IsNullOrWhiteSpace(body.ClientId) ? (sameHost ? saved.ClientId : "") : body.ClientId.Trim(),
                ClientSecret = secret,
                Scope = string.IsNullOrWhiteSpace(body.Scope) ? "monitoring" : body.Scope.Trim()
            };
        }

        var result = await client.TestConnectionAsync(effective, ct);
        if (result.Ok && result.Locations.Count > 0)
        {
            // Only cache locations onto config when testing the saved host.
            var savedHost = NinjaApiClient.GetHostOrNull(saved.BaseUrl);
            var testedHost = NinjaApiClient.GetHostOrNull(result.BaseUrl);
            if (savedHost != null && testedHost != null && string.Equals(savedHost, testedHost, StringComparison.OrdinalIgnoreCase))
            {
                await ds.SaveDiscoveredLocationsAsync(result.Locations);
            }
        }
        return Results.Ok(result);
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
    {
        return Results.BadRequest(new { error = ex.Message });
    }
});

app.MapPost("/api/ninja/sync", async (HttpRequest req, NinjaSyncCoordinator coordinator, CancellationToken ct) =>
{
    bool replaceAll = req.Query["mode"].ToString().Equals("replace", StringComparison.OrdinalIgnoreCase);
    bool? autoPlace = req.Query.ContainsKey("autoPlace")
        ? !req.Query["autoPlace"].ToString().Equals("false", StringComparison.OrdinalIgnoreCase)
        : null;
    try
    {
        var result = await coordinator.SyncOnceAsync(replaceAll, autoPlace, "manual", ct);
        return Results.Ok(result);
    }
    catch (NinjaSyncAlreadyRunningException ex)
    {
        return Results.Conflict(new { error = ex.Message });
    }
    catch (Exception ex) when (ex is not OperationCanceledException)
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
var isRunningInIis = !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("ASPNETCORE_IIS_PHYSICAL_PATH"));
if (!isRunningInIis && !app.Urls.IsReadOnly && string.IsNullOrWhiteSpace(configuredUrls) && !args.Any(a => a.StartsWith("--urls", StringComparison.OrdinalIgnoreCase)))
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
