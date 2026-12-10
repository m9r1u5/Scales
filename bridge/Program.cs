using System.IO.Ports;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Reflection;
using System.Text;

namespace ScalesBridge
{
    public static class Program
    {
        public static string Version =
            (Assembly.GetExecutingAssembly().GetName().Version ?? new Version(1, 0, 0)).ToString(3);

        public static bool DemoMode;
        public static string DemoReason = "";

        static string[] SafePorts()
        {
            try { return SerialPort.GetPortNames(); } catch { return new string[0]; }
        }

        public static string ConfigPath;
        public static string BaseDir;
        public static Detect DetectCfg = new Detect();
        /// <summary>One movement tracker per vat (key = vat id).</summary>
        public static volatile Dictionary<int, Tracker> Trackers = new Dictionary<int, Tracker>();
        static readonly List<string> log = new List<string>();
        public static void Log(string s)
        {
            lock (log) { log.Add(DateTime.Now.ToString("dd/MM HH:mm", System.Globalization.CultureInfo.InvariantCulture) + "  " + s); while (log.Count > 6) log.RemoveAt(0); }
        }
        public static Tracker TrackerFor(int id) { Tracker t; return Trackers.TryGetValue(id, out t) ? t : null; }

        static double DemoCap(int id) { return id == 0 ? 20000 : id == 1 ? 12000 : 10000; }
        public static int HttpPort = 8090;
        public static volatile List<SourcePoller> Pollers = new List<SourcePoller>();
        public static volatile List<ScaleState> All = new List<ScaleState>();
        public static string ConnectionNote = "";
        static readonly object reloadLock = new object();
        static volatile bool clearScreen;

        /// <summary>Settings as saved by the user (what the Connection screen shows). Null = none saved yet.</summary>
        public static BridgeConfig SavedConfig()
        {
            try { return File.Exists(ConfigPath) ? BridgeConfig.Load(ConfigPath) : null; } catch { return null; }
        }

        /// <summary>Build the readers from scales.json (or demo) and swap them in. Safe to call while running.</summary>
        public static string Reload(bool forceDemo)
        {
            lock (reloadLock)
            {
                string reason = "";
                BridgeConfig cfg = null;
                if (forceDemo) { cfg = BridgeConfig.Demo(); reason = "started with --demo"; }
                else if (!File.Exists(ConfigPath)) { cfg = BridgeConfig.Demo(); reason = "no connection set up yet"; }
                else
                {
                    try { cfg = BridgeConfig.Load(ConfigPath); }
                    catch (Exception e) { cfg = BridgeConfig.Demo(); reason = "scales.json has a mistake: " + e.Message; }
                    var ports = new HashSet<string>(SafePorts(), StringComparer.OrdinalIgnoreCase);
                    foreach (var src in cfg.Sources)
                    {
                        if (string.Equals(src.Type, "demo", StringComparison.OrdinalIgnoreCase))
                            reason = (reason == "" ? "" : reason + ", ") + "Demo selected in Connection settings";
                        else if (string.Equals(src.Type, "serial", StringComparison.OrdinalIgnoreCase) && !ports.Contains(src.ComPort ?? ""))
                        {
                            // A COM port that doesn't exist on this PC (converter not plugged in yet): simulate those vats.
                            reason = (reason == "" ? "" : reason + ", ") + (src.ComPort ?? "COM port") + " not found on this PC";
                            src.Type = "demo";
                        }
                    }
                    if (cfg.Sources.Count == 0 || cfg.Sources.All(x => x.Scales.Count == 0)) { cfg = BridgeConfig.Demo(); reason = "no vats set up yet"; }
                }

                var old = Pollers;
                foreach (var p in old) p.Stop();
                foreach (var p in old) p.Join(3000);

                int id = 0;
                var pollers = new List<SourcePoller>();
                foreach (var src in cfg.Sources) pollers.Add(new SourcePoller(src, ref id));
                DemoReason = reason;
                DemoMode = reason != "";
                DetectCfg = cfg.Detect ?? new Detect();
                DetectCfg.Clamp();

                // movement trackers: data\vat1, data\vat2 … (demo history goes to data-demo so it never mixes with real records)
                var oldTr = Trackers;
                var trs = new Dictionary<int, Tracker>();
                foreach (var sc in pollers.SelectMany(p => p.Scales))
                {
                    bool simulated = forceDemo || pollers.Any(p => p.Scales.Contains(sc) && p.IsDemo);
                    var d = Path.Combine(BaseDir, simulated ? "data-demo" : "data", "vat" + (sc.Id + 1));
                    if (simulated)
                    {
                        Tracker.SeedDemo(d, DemoCap(sc.Id) * (0.3 + 0.1 * (sc.Id % 5)), DemoCap(sc.Id), 931 + sc.Id);
                        var end = Tracker.DemoEnd(d);
                        if (end.HasValue) SourcePoller.DemoStart[sc.Id] = end.Value;
                    }
                    Tracker t;
                    if (oldTr.TryGetValue(sc.Id, out t) && t.DataDir == d) t.SetDetect(DetectCfg);
                    else t = new Tracker(d, DetectCfg);
                    t.VatName = Labels.Get(sc.Id, sc.Name);
                    trs[sc.Id] = t;
                }
                foreach (var kv in oldTr) if (!trs.Values.Contains(kv.Value)) kv.Value.Flush();
                Trackers = trs;
                All = pollers.SelectMany(p => p.Scales).ToList();
                Pollers = pollers;
                foreach (var p in pollers) p.Start();
                clearScreen = true;
                return DemoMode ? "Running in demo mode (" + reason + ")" : "Connected using the new settings";
            }
        }

        public static int Main(string[] args)
        {
            try { Console.Title = "Scales Bridge " + Version; Console.OutputEncoding = Encoding.UTF8; } catch { }

            string dir = AppContext.BaseDirectory;
            ConfigPath = Path.Combine(dir, "scales.json");
            BaseDir = dir;
            bool demo = args.Any(a => a.Equals("--demo", StringComparison.OrdinalIgnoreCase));

            var saved = SavedConfig();
            if (saved != null) HttpPort = saved.HttpPort;

            Updater.CleanupOld();
            Labels.Load(dir);
            Admin.Load(dir);
            VatInfo.Load(dir);

            var web = new WebServer(HttpPort, () => All);
            try { web.Start(); }
            catch (Exception e)
            {
                Console.WriteLine("Cannot open port " + HttpPort + ": " + e.Message);
                Console.WriteLine("Is the bridge already running? Press any key to close.");
                try { Console.ReadKey(true); } catch { }
                return 1;
            }
            Reload(demo);
            Updater.BeforeRestart = () => { foreach (var p in Pollers) p.Stop(); foreach (var t in Trackers.Values) t.Flush(); web.Stop(); Thread.Sleep(500); };

            // Open the indicator screen on this PC
            if (!args.Any(a => a.Equals("--no-browser", StringComparison.OrdinalIgnoreCase)))
            {
                try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("http://localhost:" + HttpPort + "/") { UseShellExecute = true }); }
                catch { }
            }

            try { Console.Clear(); } catch { }
            try { Console.CursorVisible = false; } catch { }
            while (true)
            {
                if (clearScreen) { clearScreen = false; try { Console.Clear(); } catch { } }
                Draw(Pollers, web);
                Thread.Sleep(500);
                try
                {
                    if (Console.KeyAvailable)
                    {
                        var k = Console.ReadKey(true).Key;
                        if (k == ConsoleKey.Q) break;
                        if (k == ConsoleKey.U) { var u = Updater.Start(); }
                    }
                }
                catch { }
            }
            foreach (var p in Pollers) p.Stop();
            foreach (var t in Trackers.Values) t.Flush();
            return 0;
        }

        public static string[] ComPorts() { return SafePorts(); }

        /// <summary>Remember a display's new IP address (found by its MAC) in scales.json.</summary>
        public static void SaveHost(string mac, string ip)
        {
            lock (reloadLock)
            {
                try
                {
                    var c = SavedConfig(); if (c == null) return;
                    bool changed = false;
                    foreach (var src in c.Sources)
                        if (NetFinder.NormMac(src.Mac) != "" && NetFinder.NormMac(src.Mac) == NetFinder.NormMac(mac) && src.Host != ip) { src.Host = ip; changed = true; }
                    if (changed) c.Save(ConfigPath);
                }
                catch { }
            }
        }

        static string PortList()
        {
            try { var p = SerialPort.GetPortNames(); return p.Length == 0 ? "(none found)" : string.Join(", ", p); }
            catch { return "(unknown)"; }
        }

        static List<string> LocalIps()
        {
            var list = new List<string>();
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    foreach (var ua in ni.GetIPProperties().UnicastAddresses)
                        if (ua.Address.AddressFamily == AddressFamily.InterNetwork && !ua.Address.ToString().StartsWith("169.254"))
                            list.Add(ua.Address.ToString());
                }
            }
            catch { }
            return list.Distinct().ToList();
        }

        static List<string> ipCache; static DateTime ipTime;

        static void Draw(List<SourcePoller> pollers, WebServer web)
        {
            if (ipCache == null || (DateTime.UtcNow - ipTime).TotalSeconds > 30) { ipCache = LocalIps(); ipTime = DateTime.UtcNow; }
            var sb = new StringBuilder();
            int width = 78;
            try { width = Math.Max(60, Console.WindowWidth - 1); } catch { }
            Action<string> L = s => sb.AppendLine((s ?? "").Length > width ? s.Substring(0, width) : (s ?? "").PadRight(width));

            L("SCALES BRIDGE " + Version + "   (read only - nothing is written to the indicators)");
            L(new string('=', Math.Min(width, 78)));
            if (DemoMode)
            {
                L("DEMO MODE - simulated weights (" + DemoReason + ").");
                L("Real vats: open Settings > Connection on the screen in your browser.");
                L("");
            }
            L("Phone app address (same Wi-Fi):");
            foreach (var ip in ipCache) L("   http://" + ip + ":" + HttpPort);
            if (ipCache.Count == 0) L("   (no network found)");
            L("");
            foreach (var p in pollers)
            {
                L("Line: " + p.Describe() + (p.LineError != "" ? "   ERROR: " + p.LineError : ""));
                L(string.Format("  {0,-14}{1,5}  {2,14}  {3,14}  {4,14}  {5}", "VAT", "ADDR", "GROSS", "NET", "TARE", "STATUS"));
                foreach (var s in p.Scales)
                {
                    lock (s)
                    {
                        string st = s.Online ? (s.Stable == false ? "moving" : "ok") : ("NO COMMS " + s.Error);
                        L(string.Format("  {0,-14}{1,5}  {2,14}  {3,14}  {4,14}  {5}",
                            Trunc(Labels.Get(s.Id, s.Name), 14), s.Address, Fmt(s.Gross, s.Dp, s.Unit), Fmt(s.Net, s.Dp, s.Unit), Fmt(s.Tare, s.Dp, s.Unit), st));
                    }
                }
                L("");
            }
            lock (log) { if (log.Count > 0) { L("Last movements:"); foreach (var x in log) L("  " + x); L(""); } }
            L("Requests from phones: " + web.Requests + "      COM ports: " + PortList());
            if (Updater.Status != "") L("Update: " + Updater.Status);
            L("Press U to update, Q to stop.");
            for (int i = 0; i < 3; i++) L("");
            try { Console.SetCursorPosition(0, 0); } catch { }
            Console.Write(sb.ToString());
        }

        static string Trunc(string s, int n) { s = s ?? ""; return s.Length > n ? s.Substring(0, n) : s; }

        static string Fmt(int? raw, int dp, string unit)
        {
            if (!raw.HasValue) return "-";
            double v = raw.Value / Math.Pow(10, dp);
            return v.ToString("F" + dp, System.Globalization.CultureInfo.InvariantCulture) + " " + unit;
        }
    }
}
