namespace CampusMap.Services;

public class NinjaPollingService : BackgroundService
{
    private readonly DataStore _store;
    private readonly NinjaSyncCoordinator _coordinator;
    private readonly ILogger<NinjaPollingService> _logger;

    public NinjaPollingService(
        DataStore store,
        NinjaSyncCoordinator coordinator,
        ILogger<NinjaPollingService> logger)
    {
        _store = store;
        _coordinator = coordinator;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(4), stoppingToken);
        }
        catch (OperationCanceledException)
        {
            return;
        }

        while (!stoppingToken.IsCancellationRequested)
        {
            TimeSpan nextWait = TimeSpan.FromSeconds(30);
            try
            {
                var cfg = await _store.GetNinjaConfigInternalAsync();
                bool configured = !string.IsNullOrWhiteSpace(cfg.BaseUrl)
                    && !string.IsNullOrWhiteSpace(cfg.ClientId)
                    && !string.IsNullOrWhiteSpace(cfg.ClientSecret);

                if (configured && cfg.PollIntervalMinutes > 0)
                {
                    try
                    {
                        await _coordinator.SyncOnceAsync(
                            replaceAll: false,
                            autoPlaceOverride: cfg.AutoPlaceOnPoll,
                            trigger: "poll",
                            ct: stoppingToken);
                    }
                    catch (NinjaSyncAlreadyRunningException)
                    {
                        // Manual sync already running; wait for next tick.
                    }
                    catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                    {
                        break;
                    }
                    catch (Exception ex)
                    {
                        _logger.LogWarning(ex, "Scheduled NinjaOne poll encountered an error; will retry next cycle.");
                    }

                    nextWait = TimeSpan.FromMinutes(Math.Clamp(cfg.PollIntervalMinutes, 1, 1440));
                }
                else
                {
                    nextWait = TimeSpan.FromMinutes(5);
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogError(ex, "Error in NinjaPollingService loop.");
                nextWait = TimeSpan.FromSeconds(30);
            }

            await _coordinator.WaitForIntervalOrWakeAsync(nextWait, stoppingToken);
        }
    }
}
