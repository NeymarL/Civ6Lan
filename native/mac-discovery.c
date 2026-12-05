// Copy locally originated Civ VI discovery datagrams to the room utun.
// Keep UDP ports and payload intact. EasyTier delivers inbound broadcasts via utun.
#include <arpa/inet.h>
#include <errno.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <pcap/pcap.h>
#include <poll.h>
#include <stdint.h>
#include <time.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/time.h>
#include <sys/stat.h>
#include <fcntl.h>

#define MAX_TAPS 32
struct tap { pcap_t *capture; struct pollfd fd; char name[IFNAMSIZ]; };
#define HISTORY 256
struct event {
    long long at;
    const char *stage;
    char iface[IFNAMSIZ], src[INET_ADDRSTRLEN], dst[INET_ADDRSTRLEN];
    unsigned sport, dport, bytes, fingerprint;
    int error;
};
static struct event events[HISTORY];
static unsigned long long observed;
static int tunnel_dlt;
static uid_t report_owner;
static char monitor_error[64];
static long long millis(struct timeval t) { return (long long)t.tv_sec*1000+t.tv_usec/1000; }

static unsigned long captured, forwarded, failed;
static int last_errno;
static unsigned last_src_port, last_dst_port;
static char out_if[IFNAMSIZ], out_ip[INET_ADDRSTRLEN], dest_ip[INET_ADDRSTRLEN];

static unsigned word(const unsigned char *p) { return ((unsigned)p[0] << 8) | p[1]; }

static int game_port(unsigned port) { return port >= 62900 && port <= 62999; }

static void record(const char *stage, const char *iface, const unsigned char *ip, const unsigned char *udp,
                   struct timeval stamp, int error) {
    struct event *e = &events[observed++ % HISTORY];
    e->at = millis(stamp); e->stage = stage; e->error = error;
    snprintf(e->iface, sizeof(e->iface), "%s", iface);
    inet_ntop(AF_INET, ip+12, e->src, sizeof(e->src));
    inet_ntop(AF_INET, ip+16, e->dst, sizeof(e->dst));
    e->sport = word(udp); e->dport = word(udp+2); e->bytes = word(udp+4)-8;
    uint32_t hash = 2166136261u;
    for (unsigned i=0; i<e->bytes; i++) hash = (hash ^ udp[8+i])*16777619u;
    e->fingerprint = hash;
}

static const unsigned char *discovery_udp(const unsigned char *ip, size_t size) {
    if (size<28 || ip[0]>>4!=4 || ip[9]!=IPPROTO_UDP || (word(ip+6)&0x3fff)) return NULL;
    size_t ihl = (ip[0]&15)*4;
    if (ihl<20 || size<ihl+8) return NULL;
    const unsigned char *udp = ip+ihl;
    size_t len = word(udp+4);
    if (len<8 || ihl+len>size || ihl+len>word(ip+2)) return NULL;
    return game_port(word(udp)) || game_port(word(udp+2)) ? udp : NULL;
}

static uint16_t udp_checksum(uint32_t src_be, uint32_t dst_be, const unsigned char *udp, size_t len) {
    uint32_t s = ntohl(src_be), d = ntohl(dst_be);
    uint32_t sum = (s >> 16) + (s & 0xffffu) + (d >> 16) + (d & 0xffffu) + IPPROTO_UDP + (uint32_t)len;
    for (size_t i = 0; i + 1 < len; i += 2) sum += ((uint32_t)udp[i] << 8) | udp[i + 1];
    if (len & 1) sum += (uint32_t)udp[len - 1] << 8;
    while (sum >> 16) sum = (sum & 0xffffu) + (sum >> 16);
    uint16_t res = (uint16_t)~sum;
    return res ? res : 0xffffu;
}

static void forward_packet(int out, struct in_addr src, struct in_addr bcast, const unsigned char *frame, size_t size,
                           const char *iface, struct timeval stamp) {
    if (size < 42 || word(frame + 12) != 0x0800) return;
    const unsigned char *ip = frame + 14, *udp = discovery_udp(ip, size-14);
    if (!udp || !game_port(word(udp+2))) return;
    size_t len = word(udp+4);
    record("lan-tx",iface,ip,udp,stamp,0);
    unsigned char packet[65535];
    memcpy(packet, udp, len);
    packet[6] = packet[7] = 0;
    uint16_t csum = udp_checksum(src.s_addr, bcast.s_addr, packet, len);
    packet[6] = (unsigned char)(csum >> 8);
    packet[7] = (unsigned char)(csum & 0xffu);
    struct sockaddr_in dest;
    memset(&dest, 0, sizeof(dest));
    dest.sin_len = sizeof(dest);
    dest.sin_family = AF_INET;
    dest.sin_addr = bcast;
    last_src_port = word(udp);
    last_dst_port = word(udp + 2);
    captured++;
    if (sendto(out, packet, len, 0, (struct sockaddr *)&dest, sizeof(dest)) == (ssize_t)len) {
        forwarded++;
        record("relay-submit",out_if,ip,udp,stamp,0);
    } else {
        last_errno = errno;
        failed++;
        record("relay-error",out_if,ip,udp,stamp,last_errno);
    }
}

static int open_output(struct ifaddrs *ifs, uint32_t prefix, struct in_addr *local_out) {
    out_if[0] = out_ip[0] = '\0';
    for (;ifs;ifs=ifs->ifa_next) {
        if (!ifs->ifa_addr || ifs->ifa_addr->sa_family != AF_INET || strncmp(ifs->ifa_name,"utun",4)) continue;
        struct sockaddr_in addr = *(struct sockaddr_in *)ifs->ifa_addr;
        if ((ntohl(addr.sin_addr.s_addr) >> 8) != prefix) continue;
        unsigned idx = if_nametoindex(ifs->ifa_name);
        int fd = socket(AF_INET,SOCK_RAW,IPPROTO_UDP), one=1;
        if (fd < 0) { last_errno = errno; continue; }
        if (!setsockopt(fd,IPPROTO_IP,IP_BOUND_IF,&idx,sizeof(idx)) &&
            !setsockopt(fd,SOL_SOCKET,SO_BROADCAST,&one,sizeof(one)) &&
            !bind(fd,(struct sockaddr *)&addr,sizeof(addr))) {
            *local_out = addr.sin_addr;
            snprintf(out_if, sizeof(out_if), "%s", ifs->ifa_name);
            inet_ntop(AF_INET, &addr.sin_addr, out_ip, sizeof(out_ip));
            return fd;
        }
        last_errno = errno;
        close(fd);
    }
    return -1;
}

static int open_taps(struct ifaddrs *ifs, struct tap *taps) {
    int n=0;
    for (;ifs && n<MAX_TAPS;ifs=ifs->ifa_next) {
        if (!ifs->ifa_addr || !ifs->ifa_netmask || ifs->ifa_addr->sa_family != AF_INET ||
            !(ifs->ifa_flags & IFF_UP) || strncmp(ifs->ifa_name,"en",2)) continue;
        struct sockaddr_in *addr=(struct sockaddr_in *)ifs->ifa_addr;
        char filter[192],err[PCAP_ERRBUF_SIZE];
        snprintf(filter,sizeof(filter),"ip and udp and src host %s and ip broadcast and dst portrange 62900-62999",inet_ntoa(addr->sin_addr));
        pcap_t *cap=pcap_open_live(ifs->ifa_name,65535,0,50,err);
        if (!cap) continue;
        struct bpf_program program;
        if (pcap_datalink(cap)!=DLT_EN10MB || pcap_setnonblock(cap,1,err)<0 ||
            pcap_compile(cap,&program,filter,1,((struct sockaddr_in *)ifs->ifa_netmask)->sin_addr.s_addr)<0) {pcap_close(cap);continue;}
        int ok=pcap_setfilter(cap,&program);
        pcap_freecode(&program);
        if (ok<0 || pcap_get_selectable_fd(cap)<0) {pcap_close(cap);continue;}
        taps[n]=(struct tap){.capture=cap,.fd={pcap_get_selectable_fd(cap),POLLIN,0}};
        snprintf(taps[n++].name, IFNAMSIZ, "%s", ifs->ifa_name);
    }
    return n;
}

// This tap observes the room interface only. It never re-injects a packet.
static int open_tunnel_tap(struct tap *tap) {
    char err[PCAP_ERRBUF_SIZE];
    pcap_t *cap=pcap_open_live(out_if,65535,0,50,err);
    if (!cap) {strcpy(monitor_error,"open-tunnel-tap"); return 0;}
    struct bpf_program filter;
    tunnel_dlt=pcap_datalink(cap);
    if ((tunnel_dlt!=DLT_NULL && tunnel_dlt!=DLT_LOOP && tunnel_dlt!=DLT_RAW) ||
        pcap_setnonblock(cap,1,err)<0 || pcap_get_selectable_fd(cap)<0 ||
        pcap_compile(cap,&filter,"ip and udp and portrange 62900-62999",1,PCAP_NETMASK_UNKNOWN)<0) {
        pcap_close(cap); strcpy(monitor_error,"configure-tunnel-tap"); return 0;
    }
    int ok=pcap_setfilter(cap,&filter);
    pcap_freecode(&filter);
    if (ok<0) {pcap_close(cap); strcpy(monitor_error,"filter-tunnel-tap"); return 0;}
    *tap=(struct tap){.capture=cap,.fd={pcap_get_selectable_fd(cap),POLLIN,0}};
    return 1;
}

static void observe_tunnel(const unsigned char *frame, size_t size, struct in_addr local, struct timeval stamp) {
    size_t offset=tunnel_dlt==DLT_RAW ? 0 : 4;
    if (size<offset) return;
    const unsigned char *ip=frame+offset, *udp=discovery_udp(ip,size-offset);
    if (!udp) return;
    if (memcmp(ip+12,&local.s_addr,4)==0) record("room-tx",out_if,ip,udp,stamp,0);
    else if (memcmp(ip+12,&local.s_addr,3)==0) record("room-rx",out_if,ip,udp,stamp,0);
}

static void write_history(int lans, int tunnel) {
    int fd=open("discovery.tmp",O_CREAT|O_TRUNC|O_WRONLY,0600);
    if (fd<0) return;
    FILE *f=fdopen(fd,"w");
    if (!f) {close(fd);return;}
    struct timeval now; gettimeofday(&now,NULL);
    fprintf(f,"{\"updatedAtMs\":%lld,\"lanInterfaces\":%d,\"roomInterfaces\":%d,\"error\":\"%s\","
              "\"total\":%llu,\"events\":[",millis(now),lans,tunnel,monitor_error,observed);
    unsigned long long first=observed>HISTORY ? observed-HISTORY : 0;
    for (unsigned long long i=first;i<observed;i++) {
        const struct event *e=&events[i%HISTORY];
        fprintf(f,"%s{\"atMs\":%lld,\"stage\":\"%s\",\"iface\":\"%s\",\"src\":\"%s\",\"dst\":\"%s\","
                  "\"sport\":%u,\"dport\":%u,\"bytes\":%u,\"fingerprint\":\"%08x\",\"errno\":%d}",
                i==first?"":",",e->at,e->stage,e->iface,e->src,e->dst,e->sport,e->dport,e->bytes,e->fingerprint,e->error);
    }
    fputs("]}",f);
    int readable = fchown(fd,report_owner,(gid_t)-1)==0 && fchmod(fd,0400)==0;
    if (fclose(f)==0 && readable) rename("discovery.tmp","discovery.json");
    else unlink("discovery.tmp");
}

// The supervisor supplies a root-owned working directory. Publish only counters.
static void status(int taps) {
    FILE *f=fopen("stats.tmp","w");
    if (!f) return;
    const char *err_str = last_errno ? strerror(last_errno) : "";
    fprintf(f,"{\"taps\":%d,\"captured\":%lu,\"forwarded\":%lu,\"failed\":%lu,\"out_if\":\"%s\",\"out_ip\":\"%s\",\"dest_ip\":\"%s\",\"last_src_port\":%u,\"last_dst_port\":%u,\"last_errno\":%d,\"last_error\":\"%s\"}",
        taps,captured,forwarded,failed,out_if,out_ip,dest_ip,last_src_port,last_dst_port,last_errno,err_str ? err_str : "");
    fclose(f);
    rename("stats.tmp","stats.json");
}

int main(int argc,char **argv) {
    struct in_addr base;
    if (argc!=3 || inet_pton(AF_INET,argv[1],&base)!=1) return 2;
    char *end;
    unsigned long owner=strtoul(argv[2],&end,10);
    if (!argv[2][0] || *end || owner>=UINT32_MAX) return 2;
    report_owner=(uid_t)owner;
    uint32_t prefix = ntohl(base.s_addr) >> 8;
    struct in_addr bcast = {.s_addr = htonl((prefix << 8) | 0xffu)};
    inet_ntop(AF_INET, &bcast, dest_ip, sizeof(dest_ip));
    for (;;) {
        struct ifaddrs *ifs;
        if (getifaddrs(&ifs)) {last_errno=errno;sleep(1);continue;}
        struct in_addr local = {.s_addr = 0};
        int out=open_output(ifs,prefix,&local);
        struct tap taps[MAX_TAPS+1];
        int lans=out<0 ? 0 : open_taps(ifs,taps);
        strcpy(monitor_error,out<0 ? "room-interface-unavailable" : "");
        int tunnel=out>=0 && open_tunnel_tap(&taps[lans]);
        int n=lans+tunnel;
        freeifaddrs(ifs);
        status(lans); write_history(lans,tunnel);
        if (n) {
            struct pollfd fds[MAX_TAPS+1];
            for(int i=0;i<n;i++) fds[i]=taps[i].fd;
            // Re-enumerate after interface changes, including Wi-Fi roaming.
            time_t until=time(NULL)+15,reported=0;
            while(time(NULL)<until && poll(fds,n,500)>=0) {
                for(int i=0;i<n;i++) if(fds[i].revents & POLLIN) {
                    struct pcap_pkthdr *header; const unsigned char *frame;
                    for(int j=0;j<128 && pcap_next_ex(taps[i].capture,&header,&frame)==1;j++)
                        if (i==lans) observe_tunnel(frame,header->caplen,local,header->ts);
                        else forward_packet(out,local,bcast,frame,header->caplen,taps[i].name,header->ts);
                }
                if(time(NULL)!=reported) {status(lans); write_history(lans,tunnel);reported=time(NULL);}
            }
        }
        for(int i=0;i<n;i++) pcap_close(taps[i].capture);
        if(out>=0) close(out);
        if(!n) sleep(1);
    }
}
