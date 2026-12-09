using System.Globalization;
using System.Text;
using System.Text.Json;

namespace ScalesBridge
{
    /// <summary>One recorded movement: product pumped into a vat, or decanted out of it.</summary>
    public class Movement
    {
        public long Id { get; set; }
        /// <summary>Local time "yyyy-MM-ddTHH:mm:ss" when the weight started changing.</summary>
        public string Start { get; set; }
        /// <summary>Local time when the weight settled again.</summary>
        public string End { get; set; }
        public double StartWeight { get; set; }
        public double EndWeight { get; set; }
        /// <summary>EndWeight - StartWeight. Positive = fuel in, negative = fuel out.</summary>
        public double Delta { get; set; }
        public string Unit { get; set; } = "kg";
        /// <summary>True when the change happened while the PC program was off or could not read the indicator.</summary>
        public bool WhileOff { get; set; }
        public string Note { get; set; } = "";
        /// <summary>Filled in when sent to the app (which vat).</summary>
        public int Vat { get; set; }
        public string VatName { get; set; }
    }

    public class Detect
    {
        /// <summary>A change smaller than this is not a movement (it shows up as variance instead).</summary>
        public double MinMovement { get; set; } = 20;
        /// <summary>The weight must stay within this band to count as "at rest".</summary>
        public double RestBand { get; set; } = 5;
        /// <summary>Seconds the weight must stay within the rest band before a movement is closed.</summary>
        public int SettleSeconds { get; set; } = 30;

        public void Clamp()
        {
            if (MinMovement < 1) MinMovement = 1;
            if (RestBand < 0.1) RestBand = 0.1;
            if (SettleSeconds < 5) SettleSeconds = 5;
            if (SettleSeconds > 600) SettleSeconds = 600;
        }
    }

    public class TrackerState
    {
        public double? Baseline { get; set; }
        public string BaselineTime { get; set; }
        public long NextId { get; set; } = 1;
    }

    public class DayRow
    {
        public string Date;
        public double? Open, Close;
        public double In, Out;
        public int NIn, NOut;
        public bool NoReadings;
        public double? Variance => Open.HasValue && Close.HasValue ? Close - Open - In + Out : (double?)null;
    }

    /// <summary>
    /// Watches every weight reading and records movements: when the weight leaves its resting value and later
    /// settles at a new value, the difference is one movement (in or out). Also writes one reading per minute
    /// to data\trend\yyyy-MM-dd.csv, which gives the opening and closing weight of every day.
    /// </summary>
    public class Tracker
    {
        public const string TimeFmt = "yyyy-MM-ddTHH:mm:ss";
        static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

        readonly object gate = new object();
        readonly string dir, trendDir, movesPath, statePath;
        Detect det;
        List<Movement> moves = new List<Movement>();
        TrackerState st = new TrackerState();

        // live detector state
        readonly Queue<(DateTime t, double w)> win = new Queue<(DateTime, double)>();
        DateTime winSince = DateTime.MinValue;
        double? baseline;
        bool moving;
        DateTime moveStart, lastRest;
        double moveStartW;
        string unit = "kg";
        public double? LastWeight;
        DateTime lastStateSave = DateTime.MinValue;

        // recent readings for the flow rate (weight per minute)
        readonly Queue<(DateTime t, double w)> flowWin = new Queue<(DateTime, double)>();

        // minute log
        DateTime minute = DateTime.MinValue;
        double minSum; int minCount;

        static readonly JsonSerializerOptions Jo = new JsonSerializerOptions { PropertyNameCaseInsensitive = true, PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = true };
        static string ToJson(object o) { return JsonSerializer.Serialize(o, Jo); }
        static T FromJson<T>(string s) { return JsonSerializer.Deserialize<T>(s, Jo); }
        public string VatName = "";

        public Tracker(string dataDir, Detect d)
        {
            dir = dataDir;
            det = d;
            trendDir = Path.Combine(dir, "trend");
            Directory.CreateDirectory(trendDir);
            movesPath = Path.Combine(dir, "movements.json");
            statePath = Path.Combine(dir, "state.json");
            try { if (File.Exists(movesPath)) moves = FromJson<List<Movement>>(File.ReadAllText(movesPath)) ?? new List<Movement>(); } catch { moves = new List<Movement>(); }
            try { if (File.Exists(statePath)) st = FromJson<TrackerState>(File.ReadAllText(statePath)) ?? new TrackerState(); } catch { st = new TrackerState(); }
            if (moves.Count > 0) st.NextId = Math.Max(st.NextId, moves.Max(m => m.Id) + 1);
        }

        public string DataDir => dir;
        public double? SavedBaseline => st.Baseline;
        public void SetDetect(Detect d) { lock (gate) det = d; }

        // ---------------- live ----------------

        /// <summary>Feed one weight reading (indicator unit, decimals applied).</summary>
        public void Sample(DateTime now, double w, string u)
        {
            lock (gate)
            {
                unit = string.IsNullOrEmpty(u) ? unit : u;
                LastWeight = w;
                LogMinute(now, w);
                flowWin.Enqueue((now, w));
                while (flowWin.Count > 0 && (now - flowWin.Peek().t).TotalSeconds > 30) flowWin.Dequeue();

                if (win.Count == 0) winSince = now;
                win.Enqueue((now, w));
                while (win.Count > 0 && (now - win.Peek().t).TotalSeconds > det.SettleSeconds) win.Dequeue();

                bool full = (now - winSince).TotalSeconds >= det.SettleSeconds - 0.5;
                double lo = double.MaxValue, hi = double.MinValue, sum = 0;
                foreach (var x in win) { lo = Math.Min(lo, x.w); hi = Math.Max(hi, x.w); sum += x.w; }
                bool settled = full && hi - lo <= det.RestBand;
                double avg = sum / Math.Max(1, win.Count);

                if (!baseline.HasValue)
                {
                    if (!settled) return;
                    baseline = Math.Round(avg, 3);
                    lastRest = now;
                    // did the weight change while the program was off?
                    if (st.Baseline.HasValue && Math.Abs(avg - st.Baseline.Value) >= det.MinMovement)
                    {
                        DateTime from;
                        if (!DateTime.TryParseExact(st.BaselineTime ?? "", TimeFmt, Inv, DateTimeStyles.None, out from)) from = now;
                        Add(from, now, st.Baseline.Value, avg, true);
                    }
                    SaveState(now, true);
                    return;
                }

                if (!moving)
                {
                    if (Math.Abs(w - baseline.Value) > det.RestBand)
                    {
                        moving = true;
                        moveStart = lastRest;
                        moveStartW = baseline.Value;
                    }
                    else
                    {
                        lastRest = now;
                        if (settled) baseline = Math.Round(avg, 3); // follow slow drift while at rest
                    }
                }
                else if (settled)
                {
                    var end = win.Peek().t;   // the weight has been steady since this moment
                    if (Math.Abs(avg - moveStartW) >= det.MinMovement) Add(moveStart, end, moveStartW, avg, false);
                    moving = false;
                    baseline = Math.Round(avg, 3);
                    lastRest = now;
                }
                SaveState(now, false);
            }
        }

        /// <summary>No reading (comms lost): the steady-weight window starts again when readings come back.</summary>
        public void Gap()
        {
            lock (gate) { win.Clear(); flowWin.Clear(); }
        }

        public void Flush()
        {
            lock (gate)
            {
                if (minCount > 0) WriteMinute();
                if (baseline.HasValue) SaveState(DateTime.Now, true);
            }
        }

        /// <summary>"rest", "in" or "out", plus the change so far while moving.</summary>
        public (string state, double sofar, string since) Status()
        {
            lock (gate)
            {
                if (!baseline.HasValue) return ("starting", 0, "");
                if (!moving) return ("rest", 0, "");
                double d = (LastWeight ?? moveStartW) - moveStartW;
                return (d >= 0 ? "in" : "out", d, moveStart.ToString(TimeFmt, Inv));
            }
        }

        /// <summary>Weight change per minute over the last 30 seconds (needs at least 10 s of readings), or null.</summary>
        public double? FlowPerMin()
        {
            lock (gate)
            {
                if (!moving || flowWin.Count < 4) return null;
                // least-squares slope, so noise on single readings doesn't jump the figure
                var t0 = flowWin.Peek().t;
                double n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, span = 0;
                foreach (var p in flowWin)
                {
                    double x = (p.t - t0).TotalSeconds;
                    n++; sx += x; sy += p.w; sxx += x * x; sxy += x * p.w; span = x;
                }
                if (span < 10) return null;
                double den = n * sxx - sx * sx;
                if (den <= 0) return null;
                return (n * sxy - sx * sy) / den * 60.0;
            }
        }

        void Add(DateTime from, DateTime to, double w0, double w1, bool whileOff)
        {
            var m = new Movement
            {
                Id = st.NextId++,
                Start = from.ToString(TimeFmt, Inv),
                End = to.ToString(TimeFmt, Inv),
                StartWeight = Math.Round(w0, 3),
                EndWeight = Math.Round(w1, 3),
                Delta = Math.Round(w1 - w0, 3),
                Unit = unit,
                WhileOff = whileOff
            };
            moves.Add(m);
            SaveMoves();
            Program.Log(VatName + "  " + (m.Delta >= 0 ? "PUMPED IN " : "DECANTED  ") + Math.Abs(m.Delta).ToString("N1", Inv) + " " + unit + "  " + m.Start.Replace('T', ' ') + " to " + m.End.Substring(11) + (whileOff ? "  (while off)" : ""));
        }

        void SaveMoves()
        {
            try
            {
                var tmp = movesPath + ".tmp";
                File.WriteAllText(tmp, ToJson(moves));
                File.Move(tmp, movesPath, true);
            }
            catch { }
        }

        void SaveState(DateTime now, bool force)
        {
            if (!force && (now - lastStateSave).TotalSeconds < 60) return;
            lastStateSave = now;
            // while a movement is going on, keep the weight it started from
            st.Baseline = moving ? moveStartW : baseline;
            st.BaselineTime = (moving ? moveStart : now).ToString(TimeFmt, Inv);
            try { File.WriteAllText(statePath, ToJson(st)); } catch { }
        }

        void LogMinute(DateTime now, double w)
        {
            var m = new DateTime(now.Year, now.Month, now.Day, now.Hour, now.Minute, 0);
            if (m != minute)
            {
                if (minCount > 0) WriteMinute();
                minute = m; minSum = 0; minCount = 0;
            }
            minSum += w; minCount++;
        }

        void WriteMinute()
        {
            try
            {
                var f = Path.Combine(trendDir, minute.ToString("yyyy-MM-dd", Inv) + ".csv");
                File.AppendAllText(f, minute.ToString("HH:mm", Inv) + "," + (minSum / minCount).ToString("0.###", Inv) + "\r\n");
            }
            catch { }
            minCount = 0;
        }

        // ---------------- history ----------------

        public bool SetNote(long id, string note)
        {
            lock (gate)
            {
                var m = moves.FirstOrDefault(x => x.Id == id);
                if (m == null) return false;
                note = (note ?? "").Trim();
                if (note.Length > 120) note = note.Substring(0, 120);
                m.Note = note;
                SaveMoves();
                return true;
            }
        }

        /// <summary>Movements that ended on or between the two dates (inclusive), newest first.</summary>
        public List<Movement> Moves(DateTime from, DateTime to)
        {
            string a = from.ToString("yyyy-MM-dd", Inv), b = to.ToString("yyyy-MM-dd", Inv) + "T99";
            lock (gate) return moves.Where(m => string.CompareOrdinal(m.End, a) >= 0 && string.CompareOrdinal(m.End, b) < 0).OrderByDescending(m => m.End).ToList();
        }

        /// <summary>Minute readings of one day: (minute of day, weight).</summary>
        public List<(int min, double w)> Trend(DateTime day)
        {
            var list = new List<(int, double)>();
            var f = Path.Combine(trendDir, day.ToString("yyyy-MM-dd", Inv) + ".csv");
            if (!File.Exists(f)) return list;
            var lines = SafeLines(f);
            foreach (var line in lines)
            {
                var p = line.Split(',');
                if (p.Length < 2 || p[0].Length != 5) continue;
                double w;
                if (!double.TryParse(p[1], NumberStyles.Float, Inv, out w)) continue;
                int h, mi;
                if (!int.TryParse(p[0].Substring(0, 2), out h) || !int.TryParse(p[0].Substring(3, 2), out mi)) continue;
                list.Add((h * 60 + mi, w));
            }
            return list;
        }

        static string[] SafeLines(string f)
        {
            try
            {
                using (var fs = new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                using (var sr = new StreamReader(fs, Encoding.UTF8))
                    return sr.ReadToEnd().Split(new[] { "\r\n", "\n" }, StringSplitOptions.RemoveEmptyEntries);
            }
            catch { return new string[0]; }
        }

        /// <summary>Last minute reading before the start of this day (looks back up to 120 days).</summary>
        double? LastBefore(DateTime day)
        {
            for (int i = 1; i <= 120; i++)
            {
                var t = Trend(day.AddDays(-i));
                if (t.Count > 0) return t[t.Count - 1].w;
            }
            return null;
        }

        /// <summary>Opening, in, out, closing and variance for every day from..to (not past today).</summary>
        public List<DayRow> Days(DateTime from, DateTime to, double? liveNow)
        {
            var today = DateTime.Now.Date;
            if (to.Date > today) to = today;
            var rows = new List<DayRow>();
            if (from.Date > to.Date) return rows;
            List<Movement> all;
            lock (gate) all = moves.ToList();

            double? carry = LastBefore(from.Date);
            for (var d = from.Date; d <= to.Date; d = d.AddDays(1))
            {
                var key = d.ToString("yyyy-MM-dd", Inv);
                var r = new DayRow { Date = key };
                var t = Trend(d);
                r.Open = carry ?? (t.Count > 0 ? t[0].w : (double?)null);
                r.Close = t.Count > 0 ? t[t.Count - 1].w : carry;
                if (d == today && liveNow.HasValue) r.Close = liveNow;
                r.NoReadings = t.Count == 0 && !(d == today && liveNow.HasValue);
                foreach (var m in all)
                {
                    if (m.End == null || !m.End.StartsWith(key, StringComparison.Ordinal)) continue;
                    if (m.Delta >= 0) { r.In += m.Delta; r.NIn++; } else { r.Out -= m.Delta; r.NOut++; }
                }
                r.In = Math.Round(r.In, 3); r.Out = Math.Round(r.Out, 3);
                rows.Add(r);
                carry = r.Close;
            }
            return rows;
        }

        // ---------------- demo history ----------------

        /// <summary>Fill an empty demo folder with 60 days of made-up history so the reports have something to show.</summary>
        public static void SeedDemo(string dataDir, double startWeight, double cap, int seed)
        {
            var trend = Path.Combine(dataDir, "trend");
            if (File.Exists(Path.Combine(dataDir, "movements.json"))) return;
            Directory.CreateDirectory(trend);
            var rnd = new Random(seed);
            var list = new List<Movement>();
            double w = startWeight;
            long id = 1;
            var today = DateTime.Now.Date;
            for (int back = 60; back >= 1; back--)
            {
                var d = today.AddDays(-back);
                var sb = new StringBuilder();
                var events = new List<(int min, double delta)>();
                if (d.DayOfWeek != DayOfWeek.Sunday)
                {
                    int outs = rnd.Next(1, 5);   // decanting into drums / IBCs / tankers
                    for (int i = 0; i < outs; i++) events.Add((rnd.Next(7 * 60, 16 * 60), -Math.Round(cap * (0.02 + rnd.NextDouble() * 0.12), 1)));
                    if (rnd.NextDouble() < 0.45) events.Add((rnd.Next(7 * 60, 14 * 60), Math.Round(cap * (0.25 + rnd.NextDouble() * 0.35), 1)));  // blend pumped in
                }
                events.Sort((a, b) => a.min.CompareTo(b.min));
                int ei = 0;
                for (int m = 0; m < 1440; m += 10)
                {
                    while (ei < events.Count && events[ei].min <= m)
                    {
                        var e = events[ei++];
                        if (w + e.delta < cap * 0.03 || w + e.delta > cap * 0.95) continue;
                        int dur = (int)Math.Max(3, Math.Abs(e.delta) / 250);
                        var st = d.AddMinutes(e.min);
                        var mv = new Movement
                        {
                            Id = id++, Start = st.ToString(TimeFmt, Inv), End = st.AddMinutes(dur).ToString(TimeFmt, Inv),
                            StartWeight = Math.Round(w, 1), EndWeight = Math.Round(w + e.delta, 1), Delta = e.delta, Unit = "kg",
                            Note = e.delta > 0 ? "Blend batch" : ""
                        };
                        list.Add(mv);
                        w += e.delta;
                    }
                    w += (rnd.NextDouble() - 0.5) * 0.4;
                    sb.Append(TimeSpan.FromMinutes(m).ToString(@"hh\:mm", Inv)).Append(',').Append(w.ToString("0.#", Inv)).Append("\r\n");
                }
                File.WriteAllText(Path.Combine(trend, d.ToString("yyyy-MM-dd", Inv) + ".csv"), sb.ToString());
            }
            File.WriteAllText(Path.Combine(dataDir, "movements.json"), ToJson(list));
            File.WriteAllText(Path.Combine(dataDir, "state.json"), ToJson(new TrackerState { Baseline = Math.Round(w, 1), BaselineTime = DateTime.Now.ToString(TimeFmt, Inv), NextId = id }));
        }

        /// <summary>The weight the made-up history ended at, so the live demo carries on from there.</summary>
        public static double? DemoEnd(string dataDir)
        {
            try { var s = FromJson<TrackerState>(File.ReadAllText(Path.Combine(dataDir, "state.json"))); return s?.Baseline; } catch { return null; }
        }
    }
}
