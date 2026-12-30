using CampusMap.Models;

namespace CampusMap.Services;

public class NinjaSyncAlreadyRunningException : InvalidOperationException
{
    public NinjaSyncAlreadyRunningException() : base("A NinjaOne sync is already in progress.") { }
}

public class NinjaSyncCoordinator
{
    private readonly DataStore _store;
    private readonly NinjaApiClient _client;
    private readonly EventHub _events;
    private readonly ILogger<NinjaSyncCoordinator> _logger;
    private readonly SemaphoreSlim _syncLock = new(1, 1);
    private readonly object _wakeLock = new();
    private CancellationTokenSource _wakeCts = new();
    private volatile bool _isSyncing;

    public bool IsSyncing => _isSyncing;

    public NinjaSyncCoordinator(
        DataStore store,
        NinjaApiClient client,
        EventHub events,
        ILogger<NinjaSyncCoordinator> logger)
    {
        _store = store;
        _client = client;
        _events = events;
        _logger = logger;
    }

    public void NotifyConfigChanged()
    {
        lock (_wakeLock)
        {
            try
            {
                _wakeCts.Cancel();
            }
            catch (ObjectDisposedException) { }
            _wakeCts = new CancellationTokenSource();
        }
    }

    public async Task WaitForIntervalOrWakeAsync(TimeSpan delay, CancellationToken stoppingToken)
    {
        CancellationToken wakeToken;
        lock (_wakeLock)
        {
            wakeToken = _wakeCts.Token;
        }

        using var linked = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken, wakeToken);
        try
        {
            await Task.Delay(delay, linked.Token);
        }
        catch (OperationCanceledException) when (!stoppingToken.IsCancellationRequested)
        {
            // Woken early because config changed.
        }
    }

    public async Task<ImportResult> SyncOnceAsync(
        bool replaceAll,
        bool? autoPlaceOverride,
        string trigger,
        CancellationToken ct = default)
    {
        if (!await _syncLock.WaitAsync(0, ct))
        {
            throw new NinjaSyncAlreadyRunningException();
        }

        _isSyncing = true;
        _events.Publish("ninja-syncing", new { trigger, startedUtc = DateTime.UtcNow });

        try
        {
            var cfg = await _store.GetNinjaConfigInternalAsync();
            // Do not auto-dump newly matched devices onto Floor 1 grids unless explicitly requested.
            // New or relocated site devices stage cleanly in each site's virtual Unplaced Annex.
            var autoPlace = autoPlaceOverride == true;

            var (devices, locations, alertCount, warnings) = await _client.FetchSyncPayloadAsync(cfg, ct);

            var result = await _store.UpsertNinjaDevicesAsync(
                devices,
                replaceAll,
                autoPlace,
                ["NinjaOne API v2"],
                warnings,
                pruneMissingFromMap: replaceAll);

            result.ActiveAlertCount = alertCount;
            result.DiscoveredLocations = locations;

            await _store.RecordNinjaSyncSuccessAsync(result.TotalCount, alertCount, locations);

            _events.Publish("ninja-updated", new
            {
                trigger,
                syncedUtc = DateTime.UtcNow,
                importedCount = result.ImportedCount,
                updatedCount = result.UpdatedCount,
                removedCount = result.RemovedCount,
                removedFromMapCount = result.RemovedFromMapCount,
                relocatedCount = result.RelocatedCount,
                totalCount = result.TotalCount,
                autoPlacedCount = result.AutoPlacedCount,
                activeAlertCount = alertCount,
                discoveredLocations = locations,
                warnings
            });

            _logger.LogInformation(
                "NinjaOne sync ({Trigger}) completed: {Total} devices, {Removed} removed ({RemovedFromMap} from map), {Relocated} relocated, {Alerts} active alerts, {Locations} locations.",
                trigger, result.TotalCount, result.RemovedCount, result.RemovedFromMapCount, result.RelocatedCount, alertCount, locations.Count);

            return result;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            await _store.RecordNinjaSyncErrorAsync(ex.Message);
            _events.Publish("ninja-error", new
            {
                trigger,
                attemptedUtc = DateTime.UtcNow,
                error = ex.Message
            });
            _logger.LogWarning(ex, "NinjaOne sync ({Trigger}) failed.", trigger);
            throw;
        }
        finally
        {
            _isSyncing = false;
            _syncLock.Release();
        }
    }

    public async Task<NinjaSyncStatusDto> GetStatusAsync()
    {
        var cfg = await _store.GetNinjaConfigInternalAsync();
        bool hasCreds = !string.IsNullOrWhiteSpace(cfg.BaseUrl)
            && !string.IsNullOrWhiteSpace(cfg.ClientId)
            && !string.IsNullOrWhiteSpace(cfg.ClientSecret);

        return new NinjaSyncStatusDto
        {
            IsSyncing = _isSyncing,
            PollingEnabled = hasCreds && cfg.PollIntervalMinutes > 0,
            PollIntervalMinutes = cfg.PollIntervalMinutes,
            LastSyncedUtc = cfg.LastSyncedUtc,
            LastAttemptUtc = cfg.LastAttemptUtc,
            LastSyncError = cfg.LastSyncError,
            LastDeviceCount = cfg.LastDeviceCount,
            LastAlertCount = cfg.LastAlertCount,
            DiscoveredLocations = cfg.DiscoveredLocations ?? []
        };
    }
}
