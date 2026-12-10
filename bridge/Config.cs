using System.Text.Json;
using System.Text.Json.Serialization;

namespace ScalesBridge
{
    public class BridgeConfig
    {
        public int HttpPort { get; set; } = 8090;
        /// <summary>network = each vat has its own display on the network; line = all vats on one RS485 line or gateway; demo.</summary>
        public string Mode { get; set; } = "line";
        public List<SourceConfig> Sources { get; set; } = new List<SourceConfig>();
        /// <summary>How movements (pumped in / decanted) are detected – the same for every vat.</summary>
        public Detect Detect { get; set; } = new Detect();

        static readonly JsonSerializerOptions Opts = new JsonSerializerOptions
        {
            PropertyNameCaseInsensitive = true,
            WriteIndented = true,
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            ReadCommentHandling = JsonCommentHandling.Skip,
            AllowTrailingCommas = true,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
        };

        public static BridgeConfig Load(string path)
        {
            var json = File.ReadAllText(path);
            var cfg = JsonSerializer.Deserialize<BridgeConfig>(json, Opts) ?? new BridgeConfig();
            if (cfg.Sources == null) cfg.Sources = new List<SourceConfig>();
            foreach (var s in cfg.Sources) if (s.Scales == null) s.Scales = new List<ScaleConfig>();
            if (cfg.Detect == null) cfg.Detect = new Detect();
            cfg.Detect.Clamp();
            return cfg;
        }

        public void Save(string path)
        {
            File.WriteAllText(path, JsonSerializer.Serialize(this, Opts));
        }

        public static readonly string[] PlantNames = { "B1", "B2", "B3", "B4", "B5", "B9" };
        public static string DefaultName(int i) { return i < PlantNames.Length ? PlantNames[i] : "VAT " + (i + 1); }

        public static BridgeConfig Example()
        {
            var c = new BridgeConfig();
            c.Sources.Add(new SourceConfig
            {
                Name = "RS485 line",
                Type = "serial",
                Driver = "wall",
                ComPort = "COM3",
                Baud = 9600,
                Parity = "None",
                DataBits = 8,
                StopBits = 1,
                Scales = new List<ScaleConfig>
                {
                    new ScaleConfig { Name = "B1", Address = 1 },
                    new ScaleConfig { Name = "B2", Address = 2 },
                    new ScaleConfig { Name = "B3", Address = 3 },
                    new ScaleConfig { Name = "B4", Address = 4 },
                    new ScaleConfig { Name = "B5", Address = 5 },
                    new ScaleConfig { Name = "B9", Address = 9 }
                }
            });
            return c;
        }

        public static BridgeConfig Demo()
        {
            var c = new BridgeConfig();
            c.Sources.Add(new SourceConfig
            {
                Name = "Demo",
                Type = "demo",
                Scales = new List<ScaleConfig>
                {
                    new ScaleConfig { Name = "B1", Address = 1 },
                    new ScaleConfig { Name = "B2", Address = 2 },
                    new ScaleConfig { Name = "B3", Address = 3 },
                    new ScaleConfig { Name = "B4", Address = 4 },
                    new ScaleConfig { Name = "B5", Address = 5 },
                    new ScaleConfig { Name = "B9", Address = 9 }
                }
            });
            return c;
        }
    }

    public class SourceConfig
    {
        public string Name { get; set; } = "Line";
        /// <summary>serial | tcp-rtu (RS485-to-Ethernet gateway, raw RTU) | modbus-tcp | demo</summary>
        public string Type { get; set; } = "serial";
        /// <summary>wall (wall mount RS485 indicator) | gmt (GMT-H2 network indicator)</summary>
        public string Driver { get; set; } = "wall";

        public string ComPort { get; set; } = "COM3";
        public int Baud { get; set; } = 9600;
        public string Parity { get; set; } = "None";
        public int DataBits { get; set; } = 8;
        public int StopBits { get; set; } = 1;

        public string Host { get; set; }
        /// <summary>MAC address of a network display – used to find it again if its IP address changes.</summary>
        public string Mac { get; set; }
        public int Port { get; set; } = 502;

        public int TimeoutMs { get; set; } = 400;
        /// <summary>Swap the two 16-bit words of 32-bit values (CD-AB order)</summary>
        public bool WordSwap { get; set; } = false;

        public List<ScaleConfig> Scales { get; set; } = new List<ScaleConfig>();
    }

    public class ScaleConfig
    {
        public string Name { get; set; } = "VAT";
        public int Address { get; set; } = 1;
    }
}
