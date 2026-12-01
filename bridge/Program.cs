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

        public static int Main(string[] args)
        {
            try { Console.Title = "Scales Bridge " + Version; Console.OutputEncoding = Encoding.UTF8; } catch { }

            string dir = AppContext.BaseDirectory;
            string cfgPath = Path.Combine(dir, "scales.json");
            bool demo = args.Any(a => a.Equals("--demo", StringComparison.OrdinalIgnoreCase));

            BridgeConfig cfg;
            if (demo || !File.Exists(cfgPath))
            {
                // No settings yet (or --demo): show simulated vats straight away. Nothing to set up.
                cfg = BridgeConfig.Demo();
                DemoReason = demo ? "started with --demo" : "no settings yet (scales.json not found)";
            }
            else
            {
                try { cfg = BridgeConfig.Load(cfgPath); }
                catch (Exception e)
                {
                    Console.WriteLine("scales.json has a mistake in it: " + e.Message);
                    Console.WriteLine("Press any key to close.");
                    try { Console.ReadKey(true); } catch { }
                    return 1;
                }
                // A COM port that doesn't exist on this PC (converter not plugged in yet): simulate those vats.
                var ports = new HashSet<string>(SafePorts(), StringComparer.OrdinalIgnoreCase);
                foreach (var src in cfg.Sources)
                {
                    if (string.Equals(src.Type, "serial", StringComparison.OrdinalIgnoreCase) && !ports.Contains(src.ComPort ?? ""))
                    {
                        DemoReason = (DemoReason == "" ? "" : DemoReason + ", ") + (src.ComPort ?? "COM port") + " not found on this PC";
                        src.Type = "demo";
                    }
                }
                if (cfg.Sources.Count == 0) { cfg = BridgeConfig.Demo(); DemoReason = "no vats set up yet"; }
            }
            DemoMode = DemoReason != "";

            Updater.CleanupOld();
            Labels.Load(dir);
            int id = 0;
            var pollers = new List<SourcePoller>();
            foreach (var src in cfg.Sources) pollers.Add(new SourcePoller(src, ref id));
            var all = pollers.SelectMany(p => p.Scales).ToList();

            var web = new WebServer(cfg.HttpPort, () => all);
            try { web.Start(); }
            catch (Exception e)
            {
                Console.WriteLine("Cannot open port " + cfg.HttpPort + ": " + e.Message);
                Console.WriteLine("Is the bridge already running? Press any key to close.");
                try { Console.ReadKey(true); } catch { }
                return 1;
            }
            foreach (var p in pollers) p.Start();
            Updater.BeforeRestart = () => { foreach (var p in pollers) p.Stop(); web.Stop(); Thread.Sleep(500); };

            // Open the indicator screen on this PC
            if (!args.Any(a => a.Equals("--no-browser", StringComparison.OrdinalIgnoreCase)))
            {
                try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("http://localhost:" + cfg.HttpPort + "/") { UseShellExecute = true }); }
                catch { }
            }

            try { Console.Clear(); } catch { }
            try { Console.CursorVisible = false; } catch { }
            while (true)
            {
                Draw(cfg, pollers, web);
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
            foreach (var p in pollers) p.Stop();
            return 0;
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

        static void Draw(BridgeConfig cfg, List<SourcePoller> pollers, WebServer web)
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
                L("Real vats: copy scales.example.json to scales.json, set the COM port, restart.");
                L("");
            }
            L("Phone app address (same Wi-Fi):");
            foreach (var ip in ipCache) L("   http://" + ip + ":" + cfg.HttpPort);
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
