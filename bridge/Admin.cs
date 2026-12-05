using System.Security.Cryptography;
using System.Text.Json;

namespace ScalesBridge
{
    /// <summary>Admin password that lets phones change the connection settings. Stored hashed in admin.json next to the exe.</summary>
    public static class Admin
    {
        static string path;
        static byte[] salt, hash;
        static readonly Dictionary<string, List<DateTime>> fails = new Dictionary<string, List<DateTime>>();

        public static bool HasPassword => hash != null;

        public static void Load(string dir)
        {
            path = Path.Combine(dir, "admin.json");
            try
            {
                if (!File.Exists(path)) return;
                var d = JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(path));
                salt = Convert.FromBase64String(d["salt"]);
                hash = Convert.FromBase64String(d["hash"]);
            }
            catch { salt = null; hash = null; }
        }

        static byte[] Hash(string pw, byte[] s)
        {
            return Rfc2898DeriveBytes.Pbkdf2(pw ?? "", s, 100000, HashAlgorithmName.SHA256, 32);
        }

        public static void Set(string pw)
        {
            if (string.IsNullOrEmpty(pw)) { hash = null; salt = null; try { File.Delete(path); } catch { } return; }
            if (pw.Length < 4) throw new Exception("Password must be at least 4 characters");
            var s = RandomNumberGenerator.GetBytes(16);
            var h = Hash(pw, s);
            File.WriteAllText(path, JsonSerializer.Serialize(new Dictionary<string, string> { { "salt", Convert.ToBase64String(s) }, { "hash", Convert.ToBase64String(h) } }));
            salt = s; hash = h;
        }

        /// <summary>Returns null when the password is right, otherwise the reason. 5 wrong tries locks that phone out for 5 minutes.</summary>
        public static string Check(string ip, string pw)
        {
            if (hash == null) return "No admin password has been set on the PC yet.";
            lock (fails)
            {
                List<DateTime> list;
                if (!fails.TryGetValue(ip, out list)) { list = new List<DateTime>(); fails[ip] = list; }
                list.RemoveAll(t => (DateTime.UtcNow - t).TotalMinutes > 5);
                if (list.Count >= 5) return "Too many wrong passwords. Try again in 5 minutes.";
                if (CryptographicOperations.FixedTimeEquals(Hash(pw, salt), hash)) { list.Clear(); return null; }
                list.Add(DateTime.UtcNow);
            }
            Thread.Sleep(800);
            return "Wrong admin password.";
        }
    }
}
