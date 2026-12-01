using System.Text.Json;

namespace ScalesBridge
{
    /// <summary>Your own vat labels (e.g. "B1"), saved in labels.json next to the exe. Only stored on this PC – never sent to the indicators.</summary>
    public static class Labels
    {
        static readonly Dictionary<int, string> map = new Dictionary<int, string>();
        static string path;

        public static void Load(string dir)
        {
            path = Path.Combine(dir, "labels.json");
            try
            {
                if (!File.Exists(path)) return;
                var d = JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(path));
                if (d == null) return;
                lock (map) foreach (var kv in d) { int id; if (int.TryParse(kv.Key, out id) && !string.IsNullOrWhiteSpace(kv.Value)) map[id] = kv.Value; }
            }
            catch { }
        }

        public static string Get(int id, string fallback)
        {
            lock (map) { string v; return map.TryGetValue(id, out v) ? v : fallback; }
        }

        public static void Set(int id, string name)
        {
            name = (name ?? "").Trim();
            if (name.Length > 16) name = name.Substring(0, 16);
            lock (map)
            {
                if (name == "") map.Remove(id); else map[id] = name;
                var d = map.ToDictionary(k => k.Key.ToString(), k => k.Value);
                try { File.WriteAllText(path, JsonSerializer.Serialize(d, new JsonSerializerOptions { WriteIndented = true })); } catch { }
            }
        }
    }
}
