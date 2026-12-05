// Passive Winsock observer. EasyTier owns all forwarding and the game's UDP ports.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Threading;
using System.Web.Script.Serialization;

public sealed class Civ6Discovery {
    private sealed class Tap {
        public Socket Socket;
        public uint Address, Broadcast;
        public bool Room;
        public string Id;
    }
    private readonly string directory;
    private readonly uint prefix;
    private readonly Dictionary<uint,Tap> taps = new Dictionary<uint,Tap>();
    private readonly Queue<object> events = new Queue<object>();
    private readonly List<string> errors = new List<string>();
    private readonly byte[] buffer = new byte[65535];
    private long total;
    private readonly Thread worker;
    private volatile bool stopped;

    public Civ6Discovery(string network, string directory) {
        this.directory = directory;
        prefix = Number(IPAddress.Parse(network).GetAddressBytes(),0) >> 8;
        worker = new Thread(Run) { IsBackground = true };
        worker.Start();
    }
    public void Stop() { stopped = true; worker.Join(2000); }
    private static uint Number(byte[] b,int i) { return (uint)b[i]<<24 | (uint)b[i+1]<<16 | (uint)b[i+2]<<8 | b[i+3]; }
    private static int Word(byte[] b,int i) { return (b[i]<<8) | b[i+1]; }
    private static bool GamePort(int port) { return port>=62900 && port<=62999; }
    private static long Now() { return (DateTime.UtcNow.Ticks-621355968000000000L)/10000; }
    private void Remove(uint key) { taps[key].Socket.Dispose(); taps.Remove(key); }

    private void UpdateInterfaces() {
        var live = new HashSet<uint>();
        errors.Clear();
        foreach (var adapter in NetworkInterface.GetAllNetworkInterfaces()) {
            if (adapter.OperationalStatus!=OperationalStatus.Up) continue;
            var props = adapter.GetIPProperties();
            foreach (var ip in props.UnicastAddresses) {
                if (ip.Address.AddressFamily!=AddressFamily.InterNetwork || IPAddress.IsLoopback(ip.Address)) continue;
                uint address = Number(ip.Address.GetAddressBytes(),0);
                bool room = (address>>8)==prefix;
                if (!room && adapter.NetworkInterfaceType!=NetworkInterfaceType.Ethernet &&
                    adapter.NetworkInterfaceType!=NetworkInterfaceType.Wireless80211) continue;
                live.Add(address);
                if (taps.ContainsKey(address)) continue;
                Socket socket = null;
                try {
                    socket = new Socket(AddressFamily.InterNetwork,SocketType.Raw,ProtocolType.IP);
                    socket.Bind(new IPEndPoint(ip.Address,0));
                    // RCVALL_IPLEVEL observes the local IP stack without promiscuous mode.
                    socket.IOControl(IOControlCode.ReceiveAll,BitConverter.GetBytes(3),null);
                    socket.Blocking=false;
                    taps.Add(address,new Tap { Address=address, Room=room, Id=adapter.Id,
                        Broadcast=address | ~Number(ip.IPv4Mask.GetAddressBytes(),0), Socket=socket });
                } catch (Exception e) {
                    if (socket!=null) socket.Dispose();
                    errors.Add(adapter.Id+": "+e.Message);
                }
            }
        }
        foreach (uint address in new List<uint>(taps.Keys)) if (!live.Contains(address)) Remove(address);
    }

    internal static object Observe(byte[] packet,int count,uint local,uint broadcast,bool room,string iface,long at) {
        if (count<28 || packet[0]>>4!=4 || packet[9]!=17 || (Word(packet,6)&0x3fff)!=0) return null;
        int udp=(packet[0]&15)*4;
        if (udp<20 || count<udp+8) return null;
        int length=Word(packet,udp+4), sport=Word(packet,udp), dport=Word(packet,udp+2);
        if (length<8 || udp+length>count || udp+length>Word(packet,2) || !(GamePort(sport)||GamePort(dport))) return null;
        uint src=Number(packet,12), dst=Number(packet,16);
        string stage;
        if (room) {
            if (src==local) stage="room-tx";
            else if ((src>>8)==(local>>8)) stage="room-rx";
            else return null;
        } else {
            if (src!=local || (dst!=broadcast && dst!=uint.MaxValue) || !GamePort(dport)) return null;
            stage="lan-tx";
        }
        uint hash=2166136261u;
        for (int i=udp+8;i<udp+length;i++) hash=unchecked((hash^packet[i])*16777619u);
        return new { atMs=at, stage=stage, iface=iface, src=Address(packet,12), dst=Address(packet,16),
            sport=sport, dport=dport, bytes=length-8, fingerprint=hash.ToString("x8") };
    }
    private static string Address(byte[] b,int i) {
        return new IPAddress(new byte[]{b[i],b[i+1],b[i+2],b[i+3]}).ToString();
    }
    private void Drain(Tap tap) {
        for (int i=0;i<128 && !stopped;i++) {
            if (!tap.Socket.Poll(0,SelectMode.SelectRead)) return;
            int count=tap.Socket.Receive(buffer);
            object item=Observe(buffer,count,tap.Address,tap.Broadcast,tap.Room,tap.Id,Now());
            if (item==null) continue;
            if (events.Count==256) events.Dequeue();
            events.Enqueue(item); total++;
        }
    }
    private void Publish() {
        int room=0;
        foreach (Tap tap in taps.Values) if (tap.Room) room++;
        var report=new { updatedAtMs=Now(), lanInterfaces=taps.Count-room, roomInterfaces=room,
            errors=errors.ToArray(), total=total, events=events.ToArray() };
        string tmp=Path.Combine(directory,"discovery.tmp"),dest=Path.Combine(directory,"discovery.json");
        File.WriteAllText(tmp,new JavaScriptSerializer().Serialize(report));
        if (File.Exists(dest)) File.Replace(tmp,dest,null); else File.Move(tmp,dest);
    }
    private void Run() {
        var clock=Stopwatch.StartNew(); long refresh=0, publish=0;
        try {
            while (!stopped) {
                if (clock.ElapsedMilliseconds>=refresh) {
                    refresh=clock.ElapsedMilliseconds+4000;
                    try { UpdateInterfaces(); } catch(Exception e) { errors.Add(e.Message); }
                }
                foreach (Tap tap in new List<Tap>(taps.Values)) {
                    try { Drain(tap); } catch(SocketException e) {
                        if (e.SocketErrorCode==SocketError.WouldBlock) continue;
                        errors.Add(tap.Id+": "+e.SocketErrorCode); Remove(tap.Address);
                    }
                }
                if (clock.ElapsedMilliseconds>=publish) {
                    publish=clock.ElapsedMilliseconds+1000;
                    try { Publish(); } catch(IOException) { /* reader may briefly hold the snapshot */ }
                }
                Thread.Sleep(20);
            }
        } catch(Exception e) {
            errors.Add(e.Message);
            foreach (uint key in new List<uint>(taps.Keys)) Remove(key);
            try { Publish(); } catch { }
        } finally {
            foreach (Tap tap in taps.Values) tap.Socket.Dispose();
        }
    }
}
