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
                All = pollers.SelectMany(p => p.Scales).ToList();
                Pollers = pollers;
                DemoReason = reason;
                DemoMode = reason != "";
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
            Updater.BeforeRestart = () => { foreach (var p in Pollers) p.Stop(); web.Stop(); Thread.Sleep(500); };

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
            return 0;
        }

        public static string[] ComPorts() { return SafePorts(); }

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
