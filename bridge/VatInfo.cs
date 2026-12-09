using System.Text.Json;

namespace ScalesBridge
{
    public class VatDetails
    {
        public double Cap { get; set; }      // capacity in kg (0 = not set)
        public double Dens { get; set; }     // product density kg/L (0 = not set)
        public double Low { get; set; } = 10; // low level warning in %
        public string Style { get; set; } = ""; // drawing: b1, b2, plain
    }

    /// <summary>Vat details for the display (capacity, density, drawing). Saved in vats.json next to the exe – never sent to the indicators.</summary>
    public static class VatInfo
    {
        static readonly Dictionary<int, VatDetails> map = new Dictionary<int, VatDetails>();
        static string path;
        static readonly JsonSerializerOptions opts = new JsonSerializerOptions { PropertyNameCaseInsensitive = true, PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = true };

        public static void Load(string dir)
        {
            path = Path.Combine(dir, "vats.json");
            try
            {
                if (!File.Exists(path)) return;
                var d = JsonSerializer.Deserialize<Dictionary<string, VatDetails>>(File.ReadAllText(path), opts);
                if (d == null) return;
                lock (map) foreach (var kv in d) { int id; if (int.TryParse(kv.Key, out id) && kv.Value != null) map[id] = kv.Value; }
            }
            catch { }
        }

        public static string DefaultStyle(int id) { return id == 0 ? "b1" : id == 1 ? "b2" : "plain"; }

        public static VatDetails Get(int id)
        {
            lock (map)
            {
                VatDetails v;
                if (!map.TryGetValue(id, out v)) v = new VatDetails();
                return new VatDetails { Cap = v.Cap, Dens = v.Dens, Low = v.Low, Style = string.IsNullOrEmpty(v.Style) ? DefaultStyle(id) : v.Style };
            }
        }

        public static void Set(int id, VatDetails v)
        {
            v.Cap = Math.Max(0, Math.Min(v.Cap, 10000000));
            v.Dens = Math.Max(0, Math.Min(v.Dens, 5));
            v.Low = Math.Max(0, Math.Min(v.Low, 90));
            var st = (v.Style ?? "").ToLowerInvariant();
            v.Style = st == "b1" || st == "b2" || st == "plain" ? st : DefaultStyle(id);
            lock (map)
            {
                map[id] = v;
                var d = map.ToDictionary(k => k.Key.ToString(), k => k.Value);
                try { File.WriteAllText(path, JsonSerializer.Serialize(d, opts)); } catch { }
            }
        }
    }
}
