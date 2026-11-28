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

#define MAX_TAPS 32
struct tap { pcap_t *capture; struct pollfd fd; };
static unsigned long captured, forwarded, failed;
static int last_errno;
static unsigned last_src_port, last_dst_port;
static char out_if[IFNAMSIZ], out_ip[INET_ADDRSTRLEN], dest_ip[INET_ADDRSTRLEN];

static unsigned word(const unsigned char *p) { return ((unsigned)p[0] << 8) | p[1]; }

static uint16_t udp_checksum(uint32_t src_be, uint32_t dst_be, const unsigned char *udp, size_t len) {
    uint32_t s = ntohl(src_be), d = ntohl(dst_be);
    uint32_t sum = (s >> 16) + (s & 0xffffu) + (d >> 16) + (d & 0xffffu) + IPPROTO_UDP + (uint32_t)len;
    for (size_t i = 0; i + 1 < len; i += 2) sum += ((uint32_t)udp[i] << 8) | udp[i + 1];
    if (len & 1) sum += (uint32_t)udp[len - 1] << 8;
    while (sum >> 16) sum = (sum & 0xffffu) + (sum >> 16);
    uint16_t res = (uint16_t)~sum;
    return res ? res : 0xffffu;
}

static void forward_packet(int out, struct in_addr src, struct in_addr bcast, const unsigned char *frame, size_t size) {
    if (size < 42 || word(frame + 12) != 0x0800) return;
    const unsigned char *ip = frame + 14;
    size_t ihl = (ip[0] & 15) * 4;
    if (ip[0] >> 4 != 4 || ihl < 20 || size < 14 + ihl + 8 ||
        (word(ip + 6) & 0x3fff) || ip[9] != IPPROTO_UDP) return;
    const unsigned char *udp = ip + ihl;
    size_t len = word(udp + 4);
    if (len < 8 || 14 + ihl + len > size || word(ip + 2) < ihl + len ||
        word(udp+2) < 62900 || word(udp+2) > 62999) return;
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
    } else {
        last_errno = errno;
        failed++;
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
        taps[n++]=(struct tap){cap,{pcap_get_selectable_fd(cap),POLLIN,0}};
    }
    return n;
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
    if (argc!=2 || inet_pton(AF_INET,argv[1],&base)!=1) return 2;
    uint32_t prefix = ntohl(base.s_addr) >> 8;
    struct in_addr bcast = {.s_addr = htonl((prefix << 8) | 0xffu)};
    inet_ntop(AF_INET, &bcast, dest_ip, sizeof(dest_ip));
    for (;;) {
        struct ifaddrs *ifs;
        if (getifaddrs(&ifs)) {last_errno=errno;sleep(1);continue;}
        struct in_addr local = {.s_addr = 0};
        int out=open_output(ifs,prefix,&local);
        struct tap taps[MAX_TAPS];
        int n=out<0 ? 0 : open_taps(ifs,taps);
        freeifaddrs(ifs);
        status(n);
        if (n) {
            struct pollfd fds[MAX_TAPS];
            for(int i=0;i<n;i++) fds[i]=taps[i].fd;
            // Re-enumerate after interface changes, including Wi-Fi roaming.
            time_t until=time(NULL)+15,reported=0;
            while(time(NULL)<until && poll(fds,n,500)>=0) {
                for(int i=0;i<n;i++) if(fds[i].revents & POLLIN) {
                    struct pcap_pkthdr *header; const unsigned char *frame;
                    for(int j=0;j<128 && pcap_next_ex(taps[i].capture,&header,&frame)==1;j++)
                        forward_packet(out,local,bcast,frame,header->caplen);
                }
                if(time(NULL)!=reported) {status(n);reported=time(NULL);}
            }
        }
        for(int i=0;i<n;i++) pcap_close(taps[i].capture);
        if(out>=0) close(out);
        if(!n) sleep(1);
    }
}
