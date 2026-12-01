using System.IO.Ports;
using System.Net.Sockets;

namespace ScalesBridge
{
    /// <summary>Thrown when the instrument answers with a Modbus exception (e.g. register not supported).</summary>
    public class ModbusException : Exception
    {
        public int Code { get; }
        public ModbusException(int code) : base("Modbus exception " + code + (code == 2 ? " (register not supported)" : "")) { Code = code; }
    }

    /// <summary>A garbled or unexpected reply (noise, wrong settings). The line itself is still fine.</summary>
    public class FrameException : Exception
    {
        public FrameException(string m) : base(m) { }
    }

    /// <summary>Read-only Modbus master. Only function 03 (read holding registers) is used: nothing is ever written to the instruments.</summary>
    public interface IModbus : IDisposable
    {
        ushort[] ReadHolding(byte unit, ushort start, ushort count);
        void Open();
        bool IsOpen { get; }
    }

    public static class Crc
    {
        public static ushort Crc16(byte[] buf, int len)
        {
            ushort crc = 0xFFFF;
            for (int i = 0; i < len; i++)
            {
                crc ^= buf[i];
                for (int b = 0; b < 8; b++)
                    crc = (crc & 1) != 0 ? (ushort)((crc >> 1) ^ 0xA001) : (ushort)(crc >> 1);
            }
            return crc;
        }
    }

    /// <summary>Modbus RTU framing over any byte channel (serial port or a TCP socket to an RS485 gateway).</summary>
    public abstract class RtuBase : IModbus
    {
        protected int TimeoutMs;
        protected abstract void Write(byte[] buf, int len);
        protected abstract int ReadSome(byte[] buf, int off, int count); // returns 0 on timeout
        protected abstract void Discard();
        public abstract void Open();
        public abstract bool IsOpen { get; }
        public abstract void Dispose();

        public ushort[] ReadHolding(byte unit, ushort start, ushort count)
        {
            var req = new byte[8];
            req[0] = unit; req[1] = 0x03;
            req[2] = (byte)(start >> 8); req[3] = (byte)start;
            req[4] = (byte)(count >> 8); req[5] = (byte)count;
            ushort crc = Crc.Crc16(req, 6);
            req[6] = (byte)crc; req[7] = (byte)(crc >> 8);

            Discard();
            Write(req, 8);

            var head = ReadExact(3);
            if (head[0] != unit) throw new FrameException("Reply from wrong address " + head[0]);
            if ((head[1] & 0x80) != 0)
            {
                ReadExact(2);
                throw new ModbusException(head[2]);
            }
            if (head[1] != 0x03) throw new FrameException("Unexpected function " + head[1]);
            int n = head[2];
            if (n != count * 2) throw new FrameException("Bad byte count " + n);
            var rest = ReadExact(n + 2);

            var all = new byte[3 + n + 2];
            Buffer.BlockCopy(head, 0, all, 0, 3);
            Buffer.BlockCopy(rest, 0, all, 3, n + 2);
            ushort got = (ushort)(all[3 + n] | (all[4 + n] << 8));
            if (got != Crc.Crc16(all, 3 + n)) throw new FrameException("CRC error");

            var regs = new ushort[count];
            for (int i = 0; i < count; i++) regs[i] = (ushort)((all[3 + i * 2] << 8) | all[4 + i * 2]);
            return regs;
        }

        byte[] ReadExact(int n)
        {
            var buf = new byte[n];
            int got = 0;
            var until = DateTime.UtcNow.AddMilliseconds(TimeoutMs);
            while (got < n)
            {
                if (DateTime.UtcNow > until) throw new TimeoutException("No reply");
                int r = ReadSome(buf, got, n - got);
                got += r;
            }
            return buf;
        }
    }

    public class RtuSerial : RtuBase
    {
        readonly SerialPort port;

        public RtuSerial(SourceConfig c)
        {
            TimeoutMs = c.TimeoutMs;
            Parity par = Parity.None;
            if (string.Equals(c.Parity, "even", StringComparison.OrdinalIgnoreCase)) par = Parity.Even;
            else if (string.Equals(c.Parity, "odd", StringComparison.OrdinalIgnoreCase)) par = Parity.Odd;
            port = new SerialPort(c.ComPort, c.Baud, par, c.DataBits, c.StopBits == 2 ? StopBits.Two : StopBits.One);
            port.ReadTimeout = 50;
            port.WriteTimeout = 500;
        }

        public override bool IsOpen => port.IsOpen;
        public override void Open() { if (!port.IsOpen) port.Open(); }
        protected override void Discard() { port.DiscardInBuffer(); }
        protected override void Write(byte[] buf, int len) { port.Write(buf, 0, len); }
        protected override int ReadSome(byte[] buf, int off, int count)
        {
            try { return port.Read(buf, off, count); }
            catch (TimeoutException) { return 0; }
        }
        public override void Dispose() { try { port.Close(); } catch { } port.Dispose(); }
    }

    /// <summary>Raw RTU frames through an RS485-to-Ethernet converter in transparent (TCP server) mode.</summary>
    public class RtuTcp : RtuBase
    {
        readonly string host; readonly int tcpPort;
        TcpClient client; NetworkStream stream;

        public RtuTcp(SourceConfig c) { host = c.Host; tcpPort = c.Port; TimeoutMs = c.TimeoutMs; }

        public override bool IsOpen => client != null && client.Connected;
        public override void Open()
        {
            if (IsOpen) return;
            Dispose();
            client = new TcpClient();
            if (!client.ConnectAsync(host, tcpPort).Wait(3000)) throw new IOException("Cannot connect to " + host + ":" + tcpPort);
            client.NoDelay = true;
            stream = client.GetStream();
            stream.ReadTimeout = 50;
        }
        protected override void Discard()
        {
            var tmp = new byte[256];
            while (stream.DataAvailable) stream.Read(tmp, 0, tmp.Length);
        }
        protected override void Write(byte[] buf, int len) { stream.Write(buf, 0, len); }
        protected override int ReadSome(byte[] buf, int off, int count)
        {
            try
            {
                int r = stream.Read(buf, off, count);
                if (r == 0) throw new IOException("Connection closed");
                return r;
            }
            catch (IOException e) when (e.InnerException is SocketException se && se.SocketErrorCode == SocketError.TimedOut) { return 0; }
        }
        public override void Dispose()
        {
            try { stream?.Dispose(); } catch { }
            try { client?.Close(); } catch { }
            stream = null; client = null;
        }
    }

    /// <summary>Standard Modbus TCP (MBAP header), e.g. instruments with a built-in network port.</summary>
    public class ModbusTcp : IModbus
    {
        readonly string host; readonly int tcpPort; readonly int timeoutMs;
        TcpClient client; NetworkStream stream; ushort tx;

        public ModbusTcp(SourceConfig c) { host = c.Host; tcpPort = c.Port; timeoutMs = Math.Max(c.TimeoutMs, 500); }

        public bool IsOpen => client != null && client.Connected;
        public void Open()
        {
            if (IsOpen) return;
            Dispose();
            client = new TcpClient();
            if (!client.ConnectAsync(host, tcpPort).Wait(3000)) throw new IOException("Cannot connect to " + host + ":" + tcpPort);
            client.NoDelay = true;
            stream = client.GetStream();
            stream.ReadTimeout = timeoutMs;
        }

        public ushort[] ReadHolding(byte unit, ushort start, ushort count)
        {
            tx++;
            var req = new byte[12];
            req[0] = (byte)(tx >> 8); req[1] = (byte)tx;
            req[2] = 0; req[3] = 0; req[4] = 0; req[5] = 6;
            req[6] = unit; req[7] = 0x03;
            req[8] = (byte)(start >> 8); req[9] = (byte)start;
            req[10] = (byte)(count >> 8); req[11] = (byte)count;
            try
            {
                stream.Write(req, 0, req.Length);
                var head = ReadExact(9);
                if ((head[7] & 0x80) != 0) throw new ModbusException(head[8]);
                int n = head[8];
                var data = ReadExact(n);
                var regs = new ushort[n / 2];
                for (int i = 0; i < regs.Length; i++) regs[i] = (ushort)((data[i * 2] << 8) | data[i * 2 + 1]);
                return regs;
            }
            catch (ModbusException) { throw; }
            catch (Exception) { Dispose(); throw; }
        }

        byte[] ReadExact(int n)
        {
            var buf = new byte[n]; int got = 0;
            while (got < n)
            {
                int r = stream.Read(buf, got, n - got);
                if (r == 0) throw new IOException("Connection closed");
                got += r;
            }
            return buf;
        }

        public void Dispose()
        {
            try { stream?.Dispose(); } catch { }
            try { client?.Close(); } catch { }
            stream = null; client = null;
        }
    }
}
