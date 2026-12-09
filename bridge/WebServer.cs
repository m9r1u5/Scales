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
                        int q = path.IndexOf('?'); if (q >= 0) path = path.Substring(0, q);
                        path = Uri.UnescapeDataString(path);

                        if (method == "OPTIONS") { Send(st, 204, "text/plain", new byte[0]); continue; }
                        bool local = c.Client.RemoteEndPoint is IPEndPoint rep && IPAddress.IsLoopback(rep.Address);
                        if (method == "GET" && path == "/api/config")
                        {
                            Send(st, 200, "application/json", ConfigJson(local));
                            continue;
                        }
                        string ip = c.Client.RemoteEndPoint is IPEndPoint rip ? rip.Address.ToString() : "?";
                        if (method == "POST" && path == "/api/unlock")
                        {
                            var why = Admin.Check(ip, JsonField(ReadBody(st, head), "password"));
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object> { { "ok", why == null }, { "message", why ?? "Unlocked" } }));
                            continue;
                        }
                        if (method == "POST" && path == "/api/admin-password")
                        {
                            var body = ReadBody(st, head);
                            string msg; bool ok = false;
                            if (!local) msg = "The admin password can only be set on the PC.";
                            else
                            {
                                try { var pw = JsonField(body, "password"); Admin.Set(pw); ok = true; msg = string.IsNullOrEmpty(pw) ? "Password removed – phones can no longer change the connection." : "Admin password saved."; }
                                catch (Exception ex) { msg = ex.Message; }
                            }
                            Send(st, 200, "application/json", JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object> { { "ok", ok }, { "message", msg } }));
                            continue;
                        }
                        if (method == "POST" && path == "/api/vats")
                        {
                            var body = ReadBody(st, head);
                            string msg; bool ok = false;
                            string why = local ? null : Admin.Check(ip, JsonField(body, "password"));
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
                            string why = local ? null : Admin.Check(ip, JsonField(body, "password"));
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

        static byte[] ConfigJson(bool local)
        {
            var saved = Program.SavedConfig();
            var src = saved != null && saved.Sources.Count > 0 ? saved.Sources[0] : null;
            if (src == null)
            {
                var ports = Program.ComPorts();
                src = new SourceConfig { Name = "Vats", Type = "demo", ComPort = ports.Length > 0 ? ports[0] : "COM3", Scales = new List<ScaleConfig>() };
                for (int i = 0; i < 6; i++) src.Scales.Add(new ScaleConfig { Name = BridgeConfig.DefaultName(i), Address = i == 5 ? 9 : i + 1 });
            }
            var d = new Dictionary<string, object>
            {
                { "canEdit", local },
                { "isPc", local },
                { "hasPassword", Admin.HasPassword },
                { "comPorts", Program.ComPorts() },
                { "source", src },
                { "lineError", string.Join("; ", Program.Pollers.Select(p => p.LineError).Where(x => !string.IsNullOrEmpty(x))) },
                { "running", Program.DemoMode ? "Demo mode (" + Program.DemoReason + ")" : "Reading the indicators" }
            };
            return JsonSerializer.SerializeToUtf8Bytes(d, CfgOpts);
        }

        static string SaveConfig(string body)
        {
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
            var cfg = new BridgeConfig { HttpPort = saved.HttpPort > 0 ? saved.HttpPort : 8090 };
            cfg.Sources.Add(src);
            foreach (var extra in saved.Sources.Skip(1)) cfg.Sources.Add(extra); // keep any extra lines set up by hand
            cfg.Save(Program.ConfigPath);
            return "Saved. " + Program.Reload(false) + ".";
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

        static string JsonField(string body, string name)
        {
            try
            {
                using (var doc = JsonDocument.Parse(body))
                    return doc.RootElement.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : "";
            }
            catch { return ""; }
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
