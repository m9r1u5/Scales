using System.Diagnostics;
using System.Net.Http;
using System.Text.Json;

namespace ScalesBridge
{
    /// <summary>Self update from the GitHub releases: download the new exe, swap it in, restart. scales.json and labels.json are kept.</summary>
    public static class Updater
    {
        const string Repo = "m9r1u5/Scales";
        public static string Status = "";
        static int busy;
        public static Action BeforeRestart;

        static HttpClient Client()
        {
            var h = new HttpClient { Timeout = TimeSpan.FromMinutes(5) };
            h.DefaultRequestHeaders.UserAgent.ParseAdd("ScalesBridge/" + Program.Version);
            return h;
        }

        public static void CleanupOld()
        {
            var exe = Environment.ProcessPath;
            if (string.IsNullOrEmpty(exe)) return;
            var old = Path.Combine(Path.GetDirectoryName(exe), "ScalesBridge.old.exe");
            for (int i = 0; i < 10 && File.Exists(old); i++)
            {
                try { File.Delete(old); } catch { Thread.Sleep(500); }
            }
        }

        static int[] Ver(string v)
        {
            return (v ?? "").TrimStart('v', 'V').Split('.').Select(x => { int n; return int.TryParse(x, out n) ? n : 0; }).ToArray();
        }

        static int Compare(string a, string b)
        {
            var x = Ver(a); var y = Ver(b);
            for (int i = 0; i < Math.Max(x.Length, y.Length); i++)
            {
                int d = (i < x.Length ? x[i] : 0) - (i < y.Length ? y[i] : 0);
                if (d != 0) return d;
            }
            return 0;
        }

        /// <summary>Returns "latest", "updating" or "error: ...". The download/restart carries on in the background.</summary>
        public static string Start()
        {
            if (Interlocked.CompareExchange(ref busy, 1, 0) != 0) return "updating";
            try
            {
                Status = "Checking for updates…";
                string tag, url = null;
                using (var h = Client())
                {
                    var json = h.GetStringAsync("https://api.github.com/repos/" + Repo + "/releases/latest").Result;
                    using (var doc = JsonDocument.Parse(json))
                    {
                        tag = doc.RootElement.GetProperty("tag_name").GetString();
                        foreach (var a in doc.RootElement.GetProperty("assets").EnumerateArray())
                            if (string.Equals(a.GetProperty("name").GetString(), "ScalesBridge.exe", StringComparison.OrdinalIgnoreCase))
                                url = a.GetProperty("browser_download_url").GetString();
                    }
                }
                if (Compare(tag, Program.Version) <= 0 || url == null)
                {
                    Status = "Up to date (" + Program.Version + ")";
                    busy = 0;
                    return "latest";
                }
                Status = "Downloading " + tag + "…";
                var t = new Thread(() => Install(url, tag)) { IsBackground = false };
                t.Start();
                return "updating";
            }
            catch (Exception e)
            {
                Status = "Update failed: " + (e.InnerException ?? e).Message;
                busy = 0;
                return "error: " + Status;
            }
        }

        static void Install(string url, string tag)
        {
            try
            {
                var exe = Environment.ProcessPath;
                var dir = Path.GetDirectoryName(exe);
                var tmp = Path.Combine(dir, "ScalesBridge.new.exe");
                var old = Path.Combine(dir, "ScalesBridge.old.exe");

                using (var h = Client())
                {
                    var bytes = h.GetByteArrayAsync(url).Result;
                    if (bytes.Length < 1000000 || bytes[0] != 'M' || bytes[1] != 'Z') throw new Exception("download incomplete");
                    File.WriteAllBytes(tmp, bytes);
                }

                Status = "Installing " + tag + "…";
                if (File.Exists(old)) File.Delete(old);
                File.Move(exe, old);      // Windows lets a running exe be renamed
                try { File.Move(tmp, exe); }
                catch { File.Move(old, exe); throw; }   // put the old one back

                Status = "Restarting…";
                try { BeforeRestart?.Invoke(); } catch { }
                var args = Environment.GetCommandLineArgs().Skip(1).Where(a => !a.Equals("--no-browser", StringComparison.OrdinalIgnoreCase)).ToList();
                args.Add("--no-browser"); // the screen is already open – it reloads by itself
                var psi = new ProcessStartInfo(exe, string.Join(" ", args)) { UseShellExecute = true, WorkingDirectory = dir };
                Process.Start(psi);
                Environment.Exit(0);
            }
            catch (Exception e)
            {
                Status = "Update failed: " + (e.InnerException ?? e).Message;
                busy = 0;
            }
        }
    }
}
