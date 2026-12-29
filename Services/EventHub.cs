using System.Collections.Concurrent;
using System.Text.Json;
using System.Threading.Channels;

namespace CampusMap.Services;

public class EventHub
{
    private readonly ConcurrentDictionary<Guid, Channel<(string EventName, string JsonData)>> _clients = new();

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    public (Guid Id, ChannelReader<(string EventName, string JsonData)> Reader) Subscribe()
    {
        var id = Guid.NewGuid();
        var channel = Channel.CreateBounded<(string, string)>(new BoundedChannelOptions(64)
        {
            FullMode = BoundedChannelFullMode.DropOldest,
            SingleReader = true,
            SingleWriter = false
        });
        _clients[id] = channel;
        return (id, channel.Reader);
    }

    public void Unsubscribe(Guid id)
    {
        if (_clients.TryRemove(id, out var channel))
        {
            channel.Writer.TryComplete();
        }
    }

    public void Publish(string eventName, object? payload = null)
    {
        var json = JsonSerializer.Serialize(payload ?? new { }, JsonOpts);
        foreach (var ch in _clients.Values)
        {
            ch.Writer.TryWrite((eventName, json));
        }
    }
}
