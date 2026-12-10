using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.Json;

namespace ScalesBridge
{
    /// <summary>Tiny HTTP server (no admin rights needed). Serves /api/scales as JSON and the phone app itself.</summary>
    public class WebServer
    {
        readonly int port;
        readonly Func<List<ScaleState>> getScales;
        readonly Dictionary<string, byte[]> files = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        TcpListener listener;
        public long Requests;

        public WebServer(int port, Func<List<ScaleState>> getScales)
        {
            this.port = port;
            this.getScales = getScales;
            var asm = Assembly.GetExecutingAssembly();
            foreach (var name in asm.GetManifestResourceNames())
            {
                var n = name.Replace('\\', '/');
                int i = n.IndexOf("www/", StringComparison.OrdinalIgnoreCase);
                if (i < 0) continue;
                using (var st = asm.GetManifestResourceStream(name))
                using (var ms = new MemoryStream()) { st.CopyTo(ms); files["/" + n.Substring(i + 4)] = ms.ToArray(); }
            }
        }

        public void Start()
        {
            listener = new TcpListener(IPAddress.Any, port);
            // after an update the old copy may still be letting go of the port: retry for a few seconds
            for (int i = 0; ; i++)
            {
                try { listener.Start(); break; }
                catch (SocketException) { if (i >= 20) throw; Thread.Sleep(500); }
            }
            var t = new Thread(() =>
            {
                while (true)
                {
                    try
                    {
                        var c = listener.AcceptTcpClient();
                        ThreadPool.QueueUserWorkItem(_ => Handle(c));
                    }
                    catch { Thread.Sleep(100); }
                }
            }) { IsBackground = true, Name = "http" };
            t.Start();
        }

        public void Stop() { try { listener.Stop(); } catch { } }

        void Handle(TcpClient c)
        {
            try
            {
                using (c)
                {
                    c.ReceiveTimeout = 5000; c.SendTimeout = 5000;
                    var st = c.GetStream();
                    // keep-alive: serve several requests per connection
                    for (int req = 0; req < 200; req++)
                    {
                        var head = ReadHead(st);
                        if (head == null) return;
                        Interlocked.Increment(ref Requests);
                        var first = head.Split(new[] { "\r\n" }, StringSplitOptions.None)[0].Split(' ');
                        if (first.Length < 2) return;
                        string method = first[0].ToUpperInvariant();
                        string path = first[1];
                        var qs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                        int q = path.IndexOf('?');
                        if (q >= 0)
                        {
                            foreach (var kv in path.Substring(q + 1).Split('&'))
                            {
                                int e = kv.IndexOf('=');
                                if (e > 0) qs[Uri.UnescapeDataString(kv.Substring(0, e))] = Uri.UnescapeDataString(kv.Substring(e + 1).Replace('+', ' '));
                            }
                            path = path.Substring(0, q);
                        }
                        path = Uri.UnescapeDataString(path);

                        if (method == "OPTIONS") { Send(st, 204, "text/plain", new byte[0]); continue; }
                        bool local = c.Client.RemoteEndPoint is IPEndPoint rep && IPAddress.IsLoopback(rep.Address);
                        if (method == "GET" && path == "/api/config")
                        {
                            // the settings themselves are only sent after the admin password (POST /api/unlock)
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object> { { "hasPassword", Admin.HasPassword }, { "isPc", local } }, CfgOpts));
                            continue;
                        }
                        string ip = c.Client.RemoteEndPoint is IPEndPoint rip ? rip.Address.ToString() : "?";
                        if (method == "POST" && path == "/api/unlock")
                        {
                            var why = Auth(local, ip, ReadBody(st, head));
                            object res = why == null ? (object)ConfigData(local) : new Dictionary<string, object> { { "ok", false }, { "message", why } };
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(res, CfgOpts));
                            continue;
                        }
                        if (method == "POST" && path == "/api/admin-password")
                        {
                            var body = ReadBody(st, head);
                            string msg; bool ok = false;
                            // changing it needs the current password (on the PC too); the first one can only be made on the PC
                            string why = Admin.HasPassword ? Admin.Check(ip, JsonField(body, "password")) : (local ? null : "Create the admin password on the PC first.");
                            if (why != null) msg = why;
                            else
                            {
                                try
                                {
                                    var pw = JsonField(body, "newPassword");
                                    if (string.IsNullOrEmpty(pw)) throw new Exception("Type the new password");
                                    bool isNew = !Admin.HasPassword;
                                    Admin.Set(pw); ok = true; msg = isNew ? "Admin password created." : "Admin password changed.";
                                }
                                catch (Exception ex) { msg = ex.Message; }
                            }
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object> { { "ok", ok }, { "message", msg } }));
                            continue;
                        }
                        if (method == "POST" && path == "/api/scan")
                        {
                            var body = ReadBody(st, head);
                            string why = Auth(local, ip, body);
                            object res;
                            if (why != null) res = new Dictionary<string, object> { { "ok", false }, { "message", why } };
                            else
                            {
                                var found = NetFinder.Scan();
                                // say which vat each display already belongs to
                                var saved = Program.SavedConfig();
                                if (saved != null)
                                    foreach (var f in found)
                                    {
                                        var src = saved.Sources.FirstOrDefault(x => x.Host == f.Ip || (NetFinder.NormMac(x.Mac) != "" && NetFinder.NormMac(x.Mac) == f.Mac));
                                        if (src != null && src.Scales.Count > 0) f.Vat = Labels.Get(Program.All.FirstOrDefault(a => a.Name == src.Scales[0].Name)?.Id ?? -1, src.Scales[0].Name);
                                    }
                                res = new Dictionary<string, object> { { "ok", true }, { "found", found } };
                            }
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(res, CfgOpts));
                            continue;
                        }
                        if (method == "POST" && path == "/api/note")
                        {
                            var body = ReadBody(st, head);
                            object res;
                            try
                            {
                                using (var doc = JsonDocument.Parse(body))
                                {
                                    int vat = doc.RootElement.GetProperty("vat").GetInt32();
                                    long id = doc.RootElement.GetProperty("id").GetInt64();
                                    var tr = Program.TrackerFor(vat);
                                    bool ok = tr != null && tr.SetNote(id, StrField(doc.RootElement, "note"));
                                    res = new Dictionary<string, object> { { "ok", ok }, { "message", ok ? "Saved" : "Movement not found" } };
                                }
                            }
                            catch { res = new Dictionary<string, object> { { "ok", false }, { "message", "Bad request" } }; }
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(res));
                            continue;
                        }
                        if (method == "POST" && path == "/api/vats")
                        {
                            var body = ReadBody(st, head);
                            string msg; bool ok = false;
                            string why = Auth(local, ip, body);
                            if (why != null) msg = why;
                            else
                            {
                                try
                                {
                                    using (var doc = JsonDocument.Parse(body))
                                        foreach (var v in doc.RootElement.GetProperty("vats").EnumerateArray())
                                        {
                                            int id = v.GetProperty("id").GetInt32();
                                            JsonElement nm;
                                            if (v.TryGetProperty("name", out nm) && nm.ValueKind == JsonValueKind.String) Labels.Set(id, nm.GetString());
                                            VatInfo.Set(id, new VatDetails { Cap = NumField(v, "cap", 0), Dens = NumField(v, "dens", 0), Low = NumField(v, "low", 10), Style = StrField(v, "style") });
                                        }
                                    ok = true; msg = "Vats saved on the PC – all phones will show them.";
                                }
                                catch (Exception ex) { msg = "Could not save: " + ex.Message; }
                            }
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object> { { "ok", ok }, { "message", msg } }));
                            continue;
                        }
                        if (method == "POST" && path == "/api/config")
                        {
                            var body = ReadBody(st, head);
                            string msg; bool ok = false;
                            string why = Auth(local, ip, body);
                            if (why != null) msg = why;
                            else
                            {
                                try { msg = SaveConfig(body); ok = true; }
                                catch (Exception ex) { msg = ex.Message; }
                            }
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object> { { "ok", ok }, { "message", msg } }));
                            continue;
                        }
                        if (method == "POST" && path == "/api/update")
                        {
                            ReadBody(st, head);
                            var r = Updater.Start();
                            Send(st, 200, "application/json", Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new Dictionary<string, string> { { "result", r }, { "status", Updater.Status }, { "version", Program.Version } })));
                            continue;
                        }
                        if (method == "POST" && path == "/api/label")
                        {
                            var body = ReadBody(st, head);
                            var lwhy = Auth(local, ip, body);
                            if (lwhy != null) { Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object> { { "ok", false }, { "message", lwhy } })); continue; }
                            try
                            {
                                using (var doc = JsonDocument.Parse(body))
                                {
                                    int id = doc.RootElement.GetProperty("id").GetInt32();
                                    string name = doc.RootElement.TryGetProperty("name", out var n) ? n.GetString() : "";
                                    Labels.Set(id, name);
                                }
                                Send(st, 200, "application/json", Encoding.UTF8.GetBytes("{\"ok\":true}"));
                            }
                            catch { Send(st, 400, "text/plain", Encoding.UTF8.GetBytes("Bad label")); }
                            continue;
                        }
                        if (method != "GET" && method != "HEAD") { Send(st, 405, "text/plain", Encoding.UTF8.GetBytes("Read only")); continue; }

                        if (path == "/api/scales") Send(st, 200, "application/json", BuildJson());
                        else if (path == "/api/moves") Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(MovesJson(qs), HistOpts));
                        else if (path == "/api/days") Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(DaysJson(qs), HistOpts));
                        else if (path == "/api/trend") Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(TrendJson(qs), HistOpts));
                        else if (path == "/api/ping") Send(st, 200, "application/json", Encoding.UTF8.GetBytes("{\"ok\":true}"));
                        else
                        {
                            if (path == "/" || path == "") path = "/index.html";
                            byte[] body;
                            if (files.TryGetValue(path, out body)) Send(st, 200, Mime(path), body);
                            else Send(st, 404, "text/plain", Encoding.UTF8.GetBytes("Not found"));
                        }
                    }
                }
            }
            catch { /* client went away */ }
        }

        static readonly JsonSerializerOptions CfgOpts = new JsonSerializerOptions { PropertyNameCaseInsensitive = true, PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

        static Dictionary<string, object> ConfigData(bool local)
        {
            var saved = Program.SavedConfig();
            var src = saved != null && saved.Sources.Count > 0 ? saved.Sources[0] : null;
            string mode = saved == null ? "network" : (saved.Mode ?? "line");
            if (saved != null && src != null && string.Equals(src.Type, "demo", StringComparison.OrdinalIgnoreCase)) mode = "demo";
            if (src == null)
            {
                var ports = Program.ComPorts();
                src = new SourceConfig { Name = "Vats", Type = "serial", ComPort = ports.Length > 0 ? ports[0] : "COM3", Scales = new List<ScaleConfig>() };
                for (int i = 0; i < 6; i++) src.Scales.Add(new ScaleConfig { Name = BridgeConfig.DefaultName(i), Address = i == 5 ? 9 : i + 1 });
            }
            // network mode: one display per vat
            var vats = new List<Dictionary<string, object>>();
            if (saved != null && mode == "network")
            {
                foreach (var x in saved.Sources)
                    foreach (var sc in x.Scales)
                        vats.Add(new Dictionary<string, object> { { "host", x.Host ?? "" }, { "port", x.Port }, { "mac", NetFinder.NormMac(x.Mac) }, { "unit", sc.Address }, { "driver", x.Driver ?? "gmt" } });
            }
            if (vats.Count == 0)
                for (int i = 0; i < 6; i++) vats.Add(new Dictionary<string, object> { { "host", "" }, { "port", 502 }, { "mac", "" }, { "unit", 1 }, { "driver", "gmt" } });
            var d = new Dictionary<string, object>
            {
                { "ok", true },
                { "message", "Unlocked" },
                { "canEdit", true },
                { "isPc", local },
                { "hasPassword", Admin.HasPassword },
                { "comPorts", Program.ComPorts() },
                { "mode", mode },
                { "source", src },
                { "vats", vats },
                { "detect", Program.DetectCfg },
                { "lineError", string.Join("; ", Program.Pollers.Select(p => p.LineError).Where(x => !string.IsNullOrEmpty(x)).Distinct()) },
                { "running", Program.DemoMode ? "Demo mode (" + Program.DemoReason + ")" : "Reading the indicators" }
            };
            return d;
        }

        static string SaveConfig(string body)
        {
            string mode = "";
            try { using (var doc = JsonDocument.Parse(body)) mode = StrField(doc.RootElement, "mode"); } catch { }
            if (mode == "network") return SaveNetwork(body);
            var src = JsonSerializer.Deserialize<SourceConfig>(body, CfgOpts);
            if (src == null) throw new Exception("No settings received");
            var type = (src.Type ?? "").ToLowerInvariant();
            if (type != "serial" && type != "modbus-tcp" && type != "tcp-rtu" && type != "demo") throw new Exception("Unknown connection type");
            src.Type = type;
            src.Driver = string.Equals(src.Driver, "gmt", StringComparison.OrdinalIgnoreCase) ? "gmt" : "wall";
            if (type == "serial" && string.IsNullOrWhiteSpace(src.ComPort)) throw new Exception("Choose a COM port");
            if ((type == "modbus-tcp" || type == "tcp-rtu"))
            {
                if (string.IsNullOrWhiteSpace(src.Host)) throw new Exception("Enter the IP address of the Modbus TCP device");
                src.Host = src.Host.Trim();
                if (src.Port <= 0 || src.Port > 65535) src.Port = 502;
            }
            if (src.Scales == null || src.Scales.Count == 0) throw new Exception("Add at least one vat");
            if (src.Scales.Count > 32) throw new Exception("Maximum 32 vats");
            for (int i = 0; i < src.Scales.Count; i++)
            {
                var a = src.Scales[i].Address;
                if (a < 0 || a > 247) throw new Exception("VAT " + (i + 1) + ": address must be 1 to 247");
                src.Scales[i].Name = BridgeConfig.DefaultName(i);
            }
            if (src.TimeoutMs < 100 || src.TimeoutMs > 5000) src.TimeoutMs = type == "serial" ? 400 : 1000;
            src.Name = "Vats";

            var saved = Program.SavedConfig() ?? new BridgeConfig();
            var cfg = new BridgeConfig { HttpPort = saved.HttpPort > 0 ? saved.HttpPort : 8090, Detect = saved.Detect ?? new Detect(), Mode = type == "demo" ? "demo" : "line" };
            try
            {
                using (var doc = JsonDocument.Parse(body))
                {
                    JsonElement d;
                    if (doc.RootElement.TryGetProperty("detect", out d) && d.ValueKind == JsonValueKind.Object)
                    {
                        cfg.Detect.MinMovement = NumField(d, "minMovement", cfg.Detect.MinMovement);
                        cfg.Detect.RestBand = NumField(d, "restBand", cfg.Detect.RestBand);
                        cfg.Detect.SettleSeconds = (int)NumField(d, "settleSeconds", cfg.Detect.SettleSeconds);
                        cfg.Detect.Clamp();
                    }
                }
            }
            catch { }
            cfg.Sources.Add(src);
            if (saved.Mode != "network") foreach (var extra in saved.Sources.Skip(1)) cfg.Sources.Add(extra); // keep any extra lines set up by hand
            cfg.Save(Program.ConfigPath);
            return "Saved. " + Program.Reload(false) + ".";
        }

        // ---------------- movement history ----------------
        static readonly CultureInfo Inv = CultureInfo.InvariantCulture;
        static readonly JsonSerializerOptions HistOpts = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

        static void Range(Dictionary<string, string> qs, out DateTime from, out DateTime to)
        {
            from = DateTime.MinValue; to = DateTime.MinValue;
            string a, b;
            if (qs.TryGetValue("from", out a)) DateTime.TryParseExact(a, "yyyy-MM-dd", Inv, DateTimeStyles.None, out from);
            if (qs.TryGetValue("to", out b)) DateTime.TryParseExact(b, "yyyy-MM-dd", Inv, DateTimeStyles.None, out to);
            if (from == DateTime.MinValue) from = DateTime.Now.Date;
            if (to == DateTime.MinValue) to = from;
            if (to < from) { var t = to; to = from; from = t; }
            if ((to - from).TotalDays > 400) from = to.AddDays(-400);
        }

        /// <summary>vat=all (or missing) gives every vat, otherwise one vat id.</summary>
        static List<KeyValuePair<int, Tracker>> Pick(Dictionary<string, string> qs)
        {
            string v; int id;
            var all = Program.Trackers.OrderBy(k => k.Key).ToList();
            if (qs.TryGetValue("vat", out v) && int.TryParse(v, out id)) return all.Where(k => k.Key == id).ToList();
            return all;
        }

        static double? LiveKg(int id)
        {
            var s = Program.All.FirstOrDefault(x => x.Id == id);
            if (s == null) return null;
            lock (s) return s.Online && s.Gross.HasValue ? s.Gross.Value / Math.Pow(10, s.Dp) : (double?)null;
        }

        static object MovesJson(Dictionary<string, string> qs)
        {
            DateTime from, to; Range(qs, out from, out to);
            var list = new List<Movement>();
            foreach (var kv in Pick(qs))
                foreach (var m in kv.Value.Moves(from, to))
                {
                    list.Add(new Movement { Id = m.Id, Start = m.Start, End = m.End, StartWeight = m.StartWeight, EndWeight = m.EndWeight, Delta = m.Delta, Unit = m.Unit, WhileOff = m.WhileOff, Note = m.Note, Vat = kv.Key, VatName = Labels.Get(kv.Key, NameOf(kv.Key)) });
                }
            list = list.OrderByDescending(m => m.End).ToList();
            return new Dictionary<string, object> { { "from", from.ToString("yyyy-MM-dd", Inv) }, { "to", to.ToString("yyyy-MM-dd", Inv) }, { "minMovement", Program.DetectCfg.MinMovement }, { "moves", list } };
        }

        static string NameOf(int id) { var s = Program.All.FirstOrDefault(x => x.Id == id); return s != null ? s.Name : "VAT " + (id + 1); }

        static object DaysJson(Dictionary<string, string> qs)
        {
            DateTime from, to; Range(qs, out from, out to);
            var picked = Pick(qs);
            var sum = new List<Dictionary<string, object>>();
            List<DayRow> total = null;
            foreach (var kv in picked)
            {
                var rows = kv.Value.Days(from, to, LiveKg(kv.Key));
                if (total == null) { total = rows; continue; }
                // add this vat's figures to the running total (open/close only when every vat has a value)
                for (int i = 0; i < total.Count && i < rows.Count; i++)
                {
                    var t = total[i]; var r = rows[i];
                    t.Open = t.Open.HasValue && r.Open.HasValue ? t.Open + r.Open : null;
                    t.Close = t.Close.HasValue && r.Close.HasValue ? t.Close + r.Close : null;
                    t.In += r.In; t.Out += r.Out; t.NIn += r.NIn; t.NOut += r.NOut;
                    t.NoReadings = t.NoReadings && r.NoReadings;
                }
            }
            foreach (var r in total ?? new List<DayRow>())
                sum.Add(new Dictionary<string, object> {
                    { "date", r.Date }, { "open", Rd(r.Open) }, { "close", Rd(r.Close) }, { "in", Math.Round(r.In, 3) }, { "out", Math.Round(r.Out, 3) },
                    { "nIn", r.NIn }, { "nOut", r.NOut }, { "variance", Rd(r.Variance) }, { "noReadings", r.NoReadings } });
            return new Dictionary<string, object> { { "from", from.ToString("yyyy-MM-dd", Inv) }, { "to", to.ToString("yyyy-MM-dd", Inv) }, { "minMovement", Program.DetectCfg.MinMovement }, { "rows", sum } };
        }
        static double? Rd(double? v) { return v.HasValue ? Math.Round(v.Value, 3) : (double?)null; }

        static object TrendJson(Dictionary<string, string> qs)
        {
            DateTime d = DateTime.MinValue; string a;
            if (qs.TryGetValue("date", out a)) DateTime.TryParseExact(a, "yyyy-MM-dd", Inv, DateTimeStyles.None, out d);
            if (d == DateTime.MinValue) d = DateTime.Now.Date;
            var picked = Pick(qs);
            var pts = picked.Count == 1 ? picked[0].Value.Trend(d).Select(p => new[] { p.min, Math.Round(p.w, 2) }).ToList() : new List<double[]>();
            return new Dictionary<string, object> { { "date", d.ToString("yyyy-MM-dd", Inv) }, { "points", pts } };
        }

        static double NumField(JsonElement e, string name, double def)
        {
            JsonElement x;
            return e.TryGetProperty(name, out x) && x.ValueKind == JsonValueKind.Number ? x.GetDouble() : def;
        }

        static string StrField(JsonElement e, string name)
        {
            JsonElement x;
            return e.TryGetProperty(name, out x) && x.ValueKind == JsonValueKind.String ? x.GetString() : "";
        }

        /// <summary>null when allowed, otherwise why not. With a password set it is always needed – on the PC too (same as DS3).</summary>
        static string Auth(bool local, string ip, string body)
        {
            if (Admin.HasPassword) return Admin.Check(ip, JsonField(body, "password"));
            return local ? null : "No admin password yet – create it in Settings on the PC first.";
        }

        static string JsonField(string body, string name)
        {
            try
            {
                using (var doc = JsonDocument.Parse(body))
                    return doc.RootElement.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : "";
            }
            catch { return ""; }
        }

        static void ReadDetect(JsonElement root, Detect det)
        {
            JsonElement d;
            if (root.TryGetProperty("detect", out d) && d.ValueKind == JsonValueKind.Object)
            {
                det.MinMovement = NumField(d, "minMovement", det.MinMovement);
                det.RestBand = NumField(d, "restBand", det.RestBand);
                det.SettleSeconds = (int)NumField(d, "settleSeconds", det.SettleSeconds);
                det.Clamp();
            }
        }

        /// <summary>Each vat has its own display on the network: one connection per vat.</summary>
        static string SaveNetwork(string body)
        {
            var saved = Program.SavedConfig() ?? new BridgeConfig();
            var cfg = new BridgeConfig { HttpPort = saved.HttpPort > 0 ? saved.HttpPort : 8090, Detect = saved.Detect ?? new Detect(), Mode = "network" };
            using (var doc = JsonDocument.Parse(body))
            {
                ReadDetect(doc.RootElement, cfg.Detect);
                JsonElement vats;
                if (!doc.RootElement.TryGetProperty("vats", out vats) || vats.ValueKind != JsonValueKind.Array || vats.GetArrayLength() == 0) throw new Exception("Add at least one vat");
                if (vats.GetArrayLength() > 32) throw new Exception("Maximum 32 vats");
                int i = 0;
                foreach (var v in vats.EnumerateArray())
                {
                    string host = StrField(v, "host").Trim(), macIn = StrField(v, "mac").Trim();
                    string mac = NetFinder.NormMac(macIn);
                    string nm = BridgeConfig.DefaultName(i);
                    if (macIn != "" && mac == "") throw new Exception(nm + ": MAC address should look like 00-1A-2B-3C-4D-5E");
                    IPAddress ipa;
                    if (host != "" && !IPAddress.TryParse(host, out ipa)) throw new Exception(nm + ": IP address should look like 192.168.0.101");
                    if (host == "" && mac == "") throw new Exception(nm + ": enter the IP address (or the MAC address so it can be found)");
                    int port = (int)NumField(v, "port", 502); if (port <= 0 || port > 65535) port = 502;
                    int unit = (int)NumField(v, "unit", 1); if (unit < 0 || unit > 247) throw new Exception(nm + ": Unit ID must be 0 to 247");
                    var drv = StrField(v, "driver") == "wall" ? "wall" : "gmt";
                    cfg.Sources.Add(new SourceConfig
                    {
                        Name = nm, Type = "modbus-tcp", Driver = drv, Host = host, Port = port, Mac = mac, TimeoutMs = 1000,
                        Scales = new List<ScaleConfig> { new ScaleConfig { Name = nm, Address = unit } }
                    });
                    i++;
                }
            }
            cfg.Save(Program.ConfigPath);
            return "Saved. " + Program.Reload(false) + ".";
        }

        static string ReadBody(NetworkStream st, string head)
        {
            int len = 0;
            foreach (var line in head.Split(new[] { "\r\n" }, StringSplitOptions.None))
                if (line.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase)) int.TryParse(line.Substring(15).Trim(), out len);
            len = Math.Min(len, 4096);
            var buf = new byte[len]; int got = 0;
            while (got < len) { int r = st.Read(buf, got, len - got); if (r <= 0) break; got += r; }
            return Encoding.UTF8.GetString(buf, 0, got);
        }

        static string ReadHead(NetworkStream st)
        {
            var sb = new StringBuilder();
            var b = new byte[1];
            while (sb.Length < 16384)
            {
                int r = st.Read(b, 0, 1);
                if (r <= 0) return null;
                sb.Append((char)b[0]);
                if (sb.Length >= 4 && sb[sb.Length - 1] == '\n' && sb[sb.Length - 2] == '\r' && sb[sb.Length - 3] == '\n' && sb[sb.Length - 4] == '\r')
                    return sb.ToString();
            }
            return null;
        }

        static void Send(NetworkStream st, int code, string type, byte[] body)
        {
            string reason = code == 200 ? "OK" : code == 204 ? "No Content" : code == 404 ? "Not Found" : code == 400 ? "Bad Request" : "Error";
            var h = "HTTP/1.1 " + code + " " + reason + "\r\n" +
                    "Content-Type: " + type + "\r\n" +
                    "Content-Length: " + body.Length + "\r\n" +
                    "Cache-Control: no-store\r\n" +
                    "Access-Control-Allow-Origin: *\r\n" +
                    "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n" +
                    "Access-Control-Allow-Headers: *\r\n" +
                    "Access-Control-Allow-Private-Network: true\r\n" +
                    "Connection: keep-alive\r\n\r\n";
            var hb = Encoding.ASCII.GetBytes(h);
            st.Write(hb, 0, hb.Length);
            if (body.Length > 0) st.Write(body, 0, body.Length);
            st.Flush();
        }

        static string Mime(string p)
        {
            p = p.ToLowerInvariant();
            if (p.EndsWith(".html")) return "text/html; charset=utf-8";
            if (p.EndsWith(".js")) return "application/javascript; charset=utf-8";
            if (p.EndsWith(".css")) return "text/css; charset=utf-8";
            if (p.EndsWith(".json")) return "application/json";
            if (p.EndsWith(".png")) return "image/png";
            if (p.EndsWith(".svg")) return "image/svg+xml";
            return "application/octet-stream";
        }

        byte[] BuildJson()
        {
            using (var ms = new MemoryStream())
            {
                using (var w = new Utf8JsonWriter(ms))
                {
                    w.WriteStartObject();
                    w.WriteString("bridge", Program.Version);
                    w.WriteBoolean("demo", Program.DemoMode);
                    w.WriteString("updateStatus", Updater.Status);
                    w.WriteNumber("minMovement", Program.DetectCfg.MinMovement);
                    w.WriteNumber("restBand", Program.DetectCfg.RestBand);
                    w.WriteNumber("settleSeconds", Program.DetectCfg.SettleSeconds);
                    w.WriteNumber("time", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                    w.WriteStartArray("scales");
                    foreach (var s in getScales())
                    {
                        lock (s)
                        {
                            w.WriteStartObject();
                            w.WriteNumber("id", s.Id);
                            w.WriteString("name", Labels.Get(s.Id, s.Name));
                            w.WriteString("defaultName", s.Name);
                            w.WriteBoolean("online", s.Online);
                            w.WriteNumber("ageMs", s.LastOk == DateTime.MinValue ? -1 : (long)(DateTime.UtcNow - s.LastOk).TotalMilliseconds);
                            w.WriteString("error", s.Error ?? "");
                            w.WriteString("unit", s.Unit ?? "");
                            w.WriteNumber("dp", s.Dp);
                            Num(w, "gross", s.Gross); Num(w, "net", s.Net); Num(w, "tare", s.Tare);
                            Num(w, "min", s.Min); Num(w, "max", s.Max);
                            if (s.Stable.HasValue) w.WriteBoolean("stable", s.Stable.Value); else w.WriteNull("stable");
                            w.WriteNumber("motionBand", s.MotionBand);
                            w.WriteStartArray("sp");
                            foreach (var p in s.Sp)
                            {
                                w.WriteStartObject();
                                w.WriteNumber("n", p.N); w.WriteNumber("mode", p.Mode); w.WriteNumber("assign", p.Assign);
                                w.WriteNumber("logic", p.Logic); w.WriteNumber("value", p.Value);
                                w.WriteEndObject();
                            }
                            w.WriteEndArray();
                            w.WriteString("model", s.Model ?? "");
                            w.WriteString("fw", s.Firmware ?? "");
                            w.WriteNumber("reads", s.Reads);
                            w.WriteNumber("fails", s.Fails);
                            w.WriteNumber("address", s.Address);
                            var trk = Program.TrackerFor(s.Id);
                            if (trk != null)
                            {
                                var mst = trk.Status();
                                w.WriteString("state", mst.state); w.WriteNumber("sofar", Math.Round(mst.sofar, 2)); w.WriteString("since", mst.since ?? "");
                                var fl = trk.FlowPerMin();
                                if (fl.HasValue) w.WriteNumber("flowPerMin", Math.Round(fl.Value, 1)); else w.WriteNull("flowPerMin");
                            }
                            var vd = VatInfo.Get(s.Id);
                            // demo mode: show made-up vat sizes until real ones are entered
                            if (Program.DemoMode && vd.Cap <= 0) vd.Cap = s.Id == 0 ? 20000 : s.Id == 1 ? 12000 : 10000;
                            if (Program.DemoMode && vd.Dens <= 0) vd.Dens = 0.88;
                            w.WriteNumber("cap", vd.Cap); w.WriteNumber("dens", vd.Dens); w.WriteNumber("low", vd.Low); w.WriteString("style", vd.Style);
                            w.WriteEndObject();
                        }
                    }
                    w.WriteEndArray();
                    w.WriteEndObject();
                }
                return ms.ToArray();
            }
        }

        static void Num(Utf8JsonWriter w, string k, int? v)
        {
            if (v.HasValue) w.WriteNumber(k, v.Value); else w.WriteNull(k);
        }
    }
}
