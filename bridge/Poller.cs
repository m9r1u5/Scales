namespace ScalesBridge
{
    public class SetpointInfo
    {
        public int N; public int Mode; public int Assign; public int Logic; public int Value;
    }

    /// <summary>Latest known reading of one indicator. All weights are raw display counts; divide by 10^Dp.</summary>
    public class ScaleState
    {
        public int Id;
        public string Name;
        public string Source;
        public int Address;
        public bool Online;
        public string Error = "";
        public DateTime LastOk = DateTime.MinValue;
        public string Unit = "kg";
        public int Dp;
        public int? Gross, Net, Tare, Min, Max;
        public bool? Stable;
        public int MotionBand;
        public List<SetpointInfo> Sp = new List<SetpointInfo>();
        public string Model = "", Firmware = "";
        public long Reads, Fails;

        // for motion detection
        public readonly Queue<(DateTime t, int g)> History = new Queue<(DateTime, int)>();

        public void Snapshot(Action<ScaleState> a) { lock (this) a(this); }
    }

    /// <summary>One thread per RS485 line / gateway. Only reads registers – never writes.</summary>
    public class SourcePoller
    {
        readonly SourceConfig cfg;
        public readonly List<ScaleState> Scales = new List<ScaleState>();
        readonly Dictionary<ScaleState, DateTime> nextSlow = new Dictionary<ScaleState, DateTime>();
        readonly HashSet<string> unsupported = new HashSet<string>();
        IModbus bus;
        Thread thread;
        volatile bool running;
        readonly Random rnd = new Random();
        public string LineError = "";
        public bool IsDemo => string.Equals(cfg.Type, "demo", StringComparison.OrdinalIgnoreCase);
        /// <summary>Where each simulated vat starts (end of its made-up history).</summary>
        public static readonly System.Collections.Concurrent.ConcurrentDictionary<int, double> DemoStart = new System.Collections.Concurrent.ConcurrentDictionary<int, double>();

        public SourcePoller(SourceConfig cfg, ref int nextId)
        {
            this.cfg = cfg;
            foreach (var sc in cfg.Scales)
                Scales.Add(new ScaleState { Id = nextId++, Name = sc.Name, Address = sc.Address, Source = cfg.Name });
        }

        public string Describe()
        {
            switch ((cfg.Type ?? "").ToLowerInvariant())
            {
                case "demo": return "Demo (simulated)";
                case "tcp-rtu": return $"Gateway {cfg.Host}:{cfg.Port} (RTU)";
                case "modbus-tcp": return $"{cfg.Name}: {(string.IsNullOrEmpty(cfg.Host) ? "(no IP yet)" : cfg.Host)}:{cfg.Port}" + (string.IsNullOrEmpty(cfg.Mac) ? "" : "  MAC " + NetFinder.NormMac(cfg.Mac));
                default: return $"{cfg.ComPort} {cfg.Baud} {cfg.DataBits}{((cfg.Parity ?? "") + "N").Substring(0, 1).ToUpperInvariant()}{cfg.StopBits}";
            }
        }

        public void Start()
        {
            running = true;
            thread = new Thread(Run) { IsBackground = true, Name = "poll " + cfg.Name };
            thread.Start();
        }

        public void Stop() { running = false; }
        public void Join(int ms) { try { thread?.Join(ms); } catch { } }

        DateTime nextMacTry = DateTime.MinValue;
        static DateTime nextSweep = DateTime.MinValue;
        /// <summary>A network display that stopped answering may have been given a new IP address: look its MAC up.</summary>
        bool TryFindByMac()
        {
            if (string.IsNullOrEmpty(cfg.Mac) || !(cfg.Type == "modbus-tcp" || cfg.Type == "tcp-rtu")) return false;
            if (DateTime.UtcNow < nextMacTry) return false;
            nextMacTry = DateTime.UtcNow.AddSeconds(30);
            var ip = NetFinder.IpForMac(cfg.Mac, true);
            if (ip == null && DateTime.UtcNow >= nextSweep)
            {
                // not in the PC's ARP table: ping the local network once so the display shows up, then look again
                nextSweep = DateTime.UtcNow.AddMinutes(5);
                try { NetFinder.Scan(); } catch { }
                ip = NetFinder.IpForMac(cfg.Mac, true);
            }
            if (ip == null || ip == cfg.Host) return false;
            Program.Log((Scales.Count > 0 ? Labels.Get(Scales[0].Id, Scales[0].Name) : cfg.Name) + "  found at new IP " + ip + " (MAC " + NetFinder.NormMac(cfg.Mac) + ")");
            cfg.Host = ip;
            Program.SaveHost(cfg.Mac, ip);
            return true;
        }

        IModbus MakeBus()
        {
            switch ((cfg.Type ?? "").ToLowerInvariant())
            {
                case "tcp-rtu": return new RtuTcp(cfg);
                case "modbus-tcp": return new ModbusTcp(cfg);
                default: return new RtuSerial(cfg);
            }
        }

        void Run()
        {
            bool isDemo = string.Equals(cfg.Type, "demo", StringComparison.OrdinalIgnoreCase);
            while (running)
            {
                if (isDemo) { foreach (var s in Scales) DemoTick(s); Thread.Sleep(200); continue; }

                try
                {
                    if ((cfg.Type == "modbus-tcp" || cfg.Type == "tcp-rtu") && string.IsNullOrWhiteSpace(cfg.Host))
                    {
                        if (!TryFindByMac()) throw new IOException(string.IsNullOrEmpty(cfg.Mac) ? "No IP address set" : "No IP address – MAC not seen on the network yet");
                    }
                    if (bus == null) bus = MakeBus();
                    if (!bus.IsOpen) bus.Open();
                    LineError = "";
                }
                catch (Exception e)
                {
                    LineError = e.Message;
                    if (TryFindByMac()) { try { bus?.Dispose(); } catch { } bus = null; Thread.Sleep(200); continue; }
                    foreach (var s in Scales) MarkFail(s, "Line: " + e.Message);
                    try { bus?.Dispose(); } catch { }
                    bus = null;
                    Thread.Sleep(3000);
                    continue;
                }

                foreach (var s in Scales)
                {
                    if (!running) break;
                    try
                    {
                        if (string.Equals(cfg.Driver, "gmt", StringComparison.OrdinalIgnoreCase)) PollGmt(s);
                        else PollWall(s);
                    }
                    catch (Exception e)
                    {
                        MarkFail(s, e.Message);
                        // line problem (cable/USB unplugged, socket dropped): reopen the line on the next pass
                        if (!(e is ModbusException || e is TimeoutException || e is FrameException))
                        {
                            LineError = e.Message;
                            try { bus.Dispose(); } catch { }
                            bus = null;
                            break;
                        }
                    }
                    Thread.Sleep(15); // RS485 bus turnaround between instruments
                }
                if (Scales.Count == 0) Thread.Sleep(500);
                else Thread.Sleep(Math.Max(20, 150 - Scales.Count * 20));
            }
            try { bus?.Dispose(); } catch { }
        }

        int I32(ushort[] r, int i)
        {
            uint hi = r[i], lo = r[i + 1];
            if (cfg.WordSwap) { var t = hi; hi = lo; lo = t; }
            return unchecked((int)((hi << 16) | lo));
        }

        bool Slow(ScaleState s)
        {
            DateTime due;
            if (!nextSlow.TryGetValue(s, out due) || DateTime.UtcNow >= due)
            {
                nextSlow[s] = DateTime.UtcNow.AddSeconds(5);
                return true;
            }
            return false;
        }

        // Try an optional block; remember if the instrument says the registers don't exist.
        ushort[] Optional(ScaleState s, string key, ushort start, ushort count)
        {
            string k = s.Id + ":" + key;
            if (unsupported.Contains(k)) return null;
            try { return bus.ReadHolding((byte)s.Address, start, count); }
            catch (ModbusException) { unsupported.Add(k); return null; }
            catch (TimeoutException) { return null; }
        }

        static readonly string[] WallUnits = { "", "g", "kg", "t", "oz", "lb", "T", "N" };
        static readonly int[] WallMotion = { 0, 1, 2, 3, 5, 10, 20, 50 };

        /// <summary>Wall mount RS485 indicator register map (holding registers, 0-based).</summary>
        void PollWall(ScaleState s)
        {
            byte a = (byte)s.Address;

            // live weights: 418 tare, 420 gross, 422 net, 424 min, 426 max (32-bit signed)
            var w = bus.ReadHolding(a, 418, 10);

            if (Slow(s))
            {
                var info = Optional(s, "info", 0, 4);
                var conf = Optional(s, "conf", 400, 18);
                var sp = Optional(s, "sp", 50, 71);
                lock (s)
                {
                    if (info != null) { s.Model = info[2].ToString(); s.Firmware = info[3].ToString(); }
                    if (conf != null)
                    {
                        s.Unit = conf[0] < WallUnits.Length ? WallUnits[conf[0]] : "";
                        s.Dp = Math.Min((int)conf[1], 5);
                        int mb = conf[17];
                        s.MotionBand = mb < WallMotion.Length ? WallMotion[mb] : mb;
                    }
                    if (sp != null)
                    {
                        s.Sp.Clear();
                        int[] bases = { 50, 70, 90, 110 };
                        for (int i = 0; i < 4; i++)
                        {
                            int b = bases[i] - 50;
                            s.Sp.Add(new SetpointInfo { N = i + 1, Value = I32(sp, b), Assign = sp[b + 2], Mode = sp[b + 3], Logic = sp[b + 4] });
                        }
                    }
                }
            }

            lock (s)
            {
                s.Tare = I32(w, 0); s.Gross = I32(w, 2); s.Net = I32(w, 4); s.Min = I32(w, 6); s.Max = I32(w, 8);
                Ok(s);
            }
        }

        static readonly string[] GmtUnits = { "t", "kg", "g", "lb" };

        /// <summary>GMT-H2 network indicator register map (holding registers, 0-based).</summary>
        void PollGmt(ScaleState s)
        {
            byte a = (byte)s.Address;
            // 0-1 displayed weight, 2 status bits (1 stable, 2 zero, 8 overload), 10 gross, 12 net, 14 tare (32-bit signed)
            ushort[] w;
            bool haveStatus = true;
            try { w = bus.ReadHolding(a, 0, 16); }
            catch (ModbusException) { haveStatus = false; var g = bus.ReadHolding(a, 10, 6); w = new ushort[16]; Array.Copy(g, 0, w, 10, 6); }
            if (Slow(s))
            {
                var conf = Optional(s, "conf", 100, 4);
                if (conf != null) lock (s)
                    {
                        int u = I32(conf, 0), dp = I32(conf, 2);
                        s.Unit = u >= 0 && u < GmtUnits.Length ? GmtUnits[u] : "kg";
                        s.Dp = Math.Max(0, Math.Min(dp, 4));
                        s.MotionBand = 2;
                    }
            }
            lock (s)
            {
                s.Gross = I32(w, 10); s.Net = I32(w, 12); s.Tare = I32(w, 14);
                // this instrument has no min/max registers: track them in the bridge
                s.Min = s.Min.HasValue ? Math.Min(s.Min.Value, s.Gross.Value) : s.Gross;
                s.Max = s.Max.HasValue ? Math.Max(s.Max.Value, s.Gross.Value) : s.Gross;
                Ok(s);
                if (haveStatus) s.Stable = (w[2] & 1) != 0;
            }
        }

        void Ok(ScaleState s)
        {
            s.Online = true; s.Error = ""; s.LastOk = DateTime.UtcNow; s.Reads++;
            var tr = Program.TrackerFor(s.Id);
            if (tr != null && s.Gross.HasValue) tr.Sample(DateTime.Now, s.Gross.Value / Math.Pow(10, s.Dp), s.Unit);
            var now = DateTime.UtcNow;
            s.History.Enqueue((now, s.Gross ?? 0));
            while (s.History.Count > 0 && (now - s.History.Peek().t).TotalMilliseconds > 1000) s.History.Dequeue();
            if (s.MotionBand <= 0) s.Stable = null;
            else
            {
                int lo = int.MaxValue, hi = int.MinValue;
                foreach (var h in s.History) { lo = Math.Min(lo, h.g); hi = Math.Max(hi, h.g); }
                s.Stable = hi - lo <= s.MotionBand;
            }
        }

        void MarkFail(ScaleState s, string err)
        {
            lock (s)
            {
                s.Fails++;
                s.Error = err;
                Program.TrackerFor(s.Id)?.Gap();
                if ((DateTime.UtcNow - s.LastOk).TotalSeconds > 2) s.Online = false;
            }
        }

        // ---- demo ----
        readonly Dictionary<int, double[]> demo = new Dictionary<int, double[]>();
        void DemoTick(ScaleState s)
        {
            double[] v;
            double cap = s.Id == 0 ? 20000 : s.Id == 1 ? 12000 : 10000;
            if (!demo.TryGetValue(s.Id, out v))
            {
                double[] start = { 0.62, 0.35, 0.80, 0.12, 0.50, 0.92 };
                double[] rate = { 22, -15, 0, 18, 0, -9 };
                double w0;
                v = new double[] { DemoStart.TryGetValue(s.Id, out w0) ? w0 : cap * start[s.Id % 6], rate[s.Id % 6], 0 };
                demo[s.Id] = v;
            }
            v[0] += v[1] * 0.05 + (rnd.NextDouble() - 0.5) * 0.4; // v[1] is kg per second x4
            if (v[0] > cap * 0.95 || v[0] < cap * 0.05) { v[1] = -v[1]; }
            if (rnd.NextDouble() < 0.002) v[1] = v[1] == 0 ? (rnd.NextDouble() < 0.5 ? 20 : -14) : 0; // start / stop pumping now and then
            lock (s)
            {
                s.Unit = "kg"; s.Dp = 1; s.MotionBand = 3;
                s.Gross = (int)Math.Round(v[0] * 10); s.Tare = 0; s.Net = s.Gross;
                s.Min = s.Min.HasValue ? Math.Min(s.Min.Value, s.Gross.Value) : s.Gross;
                s.Max = s.Max.HasValue ? Math.Max(s.Max.Value, s.Gross.Value) : s.Gross;
                if (s.Sp.Count == 0)
                {
                    s.Sp.Add(new SetpointInfo { N = 1, Mode = 2, Value = 170000 });
                    s.Sp.Add(new SetpointInfo { N = 2, Mode = 1, Value = 5000 });
                    s.Sp.Add(new SetpointInfo { N = 3 });
                    s.Sp.Add(new SetpointInfo { N = 4 });
                }
                Ok(s);
            }
        }
    }
}
