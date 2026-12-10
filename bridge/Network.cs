using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.RegularExpressions;

namespace ScalesBridge
{
    /// <summary>Find network displays: MAC → IP from the PC's ARP table, and a quick scan of the local network.</summary>
    public static class NetFinder
    {
        static readonly Regex ArpLine = new Regex(@"(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-fA-F]{2}(?:[-:][0-9a-fA-F]{2}){5})", RegexOptions.Compiled);
        static Dictionary<string, string> cache = new Dictionary<string, string>();
        static DateTime cacheAt = DateTime.MinValue;

        /// <summary>"00:1A:2B:3C:4D:5E", "00-1a-2b-3c-4d-5e" and "001A2B3C4D5E" all become "00-1A-2B-3C-4D-5E".</summary>
        public static string NormMac(string mac)
        {
            var hex = Regex.Replace(mac ?? "", "[^0-9a-fA-F]", "").ToUpperInvariant();
            if (hex.Length != 12) return "";
            return string.Join("-", Enumerable.Range(0, 6).Select(i => hex.Substring(i * 2, 2)));
        }

        /// <summary>MAC → IP from "arp -a" (devices the PC has talked to recently).</summary>
        public static Dictionary<string, string> ArpTable(bool fresh = false)
        {
            if (!fresh && (DateTime.UtcNow - cacheAt).TotalSeconds < 20) return cache;
            var map = new Dictionary<string, string>();
            try
            {
                var psi = new ProcessStartInfo("arp", "-a") { RedirectStandardOutput = true, UseShellExecute = false, CreateNoWindow = true };
                using (var p = Process.Start(psi))
                {
                    var txt = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(3000);
                    foreach (Match m in ArpLine.Matches(txt))
                    {
                        var mac = NormMac(m.Groups[2].Value);
                        if (mac == "" || mac == "FF-FF-FF-FF-FF-FF" || mac.StartsWith("01-00-5E")) continue;
                        map[mac] = m.Groups[1].Value;
                    }
                }
            }
            catch { }
            cache = map; cacheAt = DateTime.UtcNow;
            return map;
        }

        public static string IpForMac(string mac, bool fresh = false)
        {
            var m = NormMac(mac); if (m == "") return null;
            string ip;
            return ArpTable(fresh).TryGetValue(m, out ip) ? ip : null;
        }

        public class Found { public string Ip { get; set; } public string Mac { get; set; } public bool Modbus { get; set; } public string Vat { get; set; } }

        /// <summary>Ping every address on this PC's local networks (up to /22) and check port 502, then read MACs from ARP.</summary>
        public static List<Found> Scan()
        {
            var targets = new List<IPAddress>();
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    foreach (var ua in ni.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork || ua.IPv4Mask == null) continue;
                        var ip = ua.Address.GetAddressBytes(); var mask = ua.IPv4Mask.GetAddressBytes();
                        if (ip[0] == 169 && ip[1] == 254) continue;
                        uint a = (uint)(ip[0] << 24 | ip[1] << 16 | ip[2] << 8 | ip[3]);
                        uint mk = (uint)(mask[0] << 24 | mask[1] << 16 | mask[2] << 8 | mask[3]);
                        if (mk < 0xFFFFFC00) mk = 0xFFFFFF00; // never sweep more than a /24 around the PC on big networks
                        uint net = a & mk, bc = net | ~mk;
                        for (uint h = net + 1; h < bc; h++)
                            if (h != a) targets.Add(new IPAddress(new[] { (byte)(h >> 24), (byte)(h >> 16), (byte)(h >> 8), (byte)h }));
                    }
                }
            }
            catch { }
            targets = targets.Distinct().Take(1024).ToList();

            var alive = new System.Collections.Concurrent.ConcurrentDictionary<string, bool>();
            var modbus = new System.Collections.Concurrent.ConcurrentDictionary<string, bool>();
            var tasks = new List<Task>();
            using (var gate = new SemaphoreSlim(128))
            {
                foreach (var t in targets)
                {
                    var ip = t;
                    tasks.Add(Task.Run(async () =>
                    {
                        await gate.WaitAsync();
                        try
                        {
                            try { using (var p = new Ping()) { var r = await p.SendPingAsync(ip, 500); if (r.Status == IPStatus.Success) alive[ip.ToString()] = true; } } catch { }
                            try
                            {
                                using (var c = new TcpClient())
                                {
                                    var conn = c.ConnectAsync(ip, 502);
                                    if (await Task.WhenAny(conn, Task.Delay(400)) == conn && c.Connected) { modbus[ip.ToString()] = true; alive[ip.ToString()] = true; }
                                }
                            }
                            catch { }
                        }
                        finally { gate.Release(); }
                    }));
                }
                Task.WaitAll(tasks.ToArray(), 15000);
            }
            var arp = ArpTable(true);
            var byIp = arp.ToDictionary(k => k.Value, k => k.Key);
            var list = new List<Found>();
            foreach (var ip in alive.Keys.Concat(arp.Values).Distinct())
            {
                if (!targets.Any(t => t.ToString() == ip)) continue;
                string mac; byIp.TryGetValue(ip, out mac);
                list.Add(new Found { Ip = ip, Mac = mac ?? "", Modbus = modbus.ContainsKey(ip) });
            }
            return list.OrderByDescending(f => f.Modbus).ThenBy(f => Version.TryParse(f.Ip, out var v) ? v : new Version()).ToList();
        }
    }
}
