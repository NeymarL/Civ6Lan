// Copy locally originated Civ VI discovery datagrams to the room utun.
// Keep UDP ports and payload intact. EasyTier delivers inbound broadcasts via utun.
#include <arpa/inet.h>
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

static unsigned word(const unsigned char *p) { return (p[0] << 8) | p[1]; }

static void forward_packet(int out, const unsigned char *frame, size_t size) {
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
    packet[6] = packet[7] = 0; // IPv4 UDP checksum is optional after changing source.
    struct sockaddr_in dest = {.sin_family=AF_INET, .sin_addr={.s_addr=INADDR_BROADCAST}};
    captured++;
    if (sendto(out, packet, len, 0, (struct sockaddr *)&dest, sizeof(dest)) == (ssize_t)len) forwarded++;
    else failed++;
}

static int open_output(struct ifaddrs *ifs, uint32_t prefix) {
    for (;ifs;ifs=ifs->ifa_next) {
        if (!ifs->ifa_addr || ifs->ifa_addr->sa_family != AF_INET || strncmp(ifs->ifa_name,"utun",4)) continue;
        struct sockaddr_in addr = *(struct sockaddr_in *)ifs->ifa_addr;
        if ((ntohl(addr.sin_addr.s_addr) >> 8) != prefix) continue;
        unsigned idx = if_nametoindex(ifs->ifa_name);
        int fd = socket(AF_INET,SOCK_RAW,IPPROTO_UDP), one=1;
        if (fd < 0) continue;
        if (!setsockopt(fd,IPPROTO_IP,IP_BOUND_IF,&idx,sizeof(idx)) &&
            !setsockopt(fd,SOL_SOCKET,SO_BROADCAST,&one,sizeof(one)) &&
            !bind(fd,(struct sockaddr *)&addr,sizeof(addr))) return fd;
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
    fprintf(f,"{\"taps\":%d,\"captured\":%lu,\"forwarded\":%lu,\"failed\":%lu}",taps,captured,forwarded,failed);
    fclose(f);
    rename("stats.tmp","stats.json");
}

int main(int argc,char **argv) {
    struct in_addr base;
    if (argc!=2 || inet_pton(AF_INET,argv[1],&base)!=1) return 2;
    for (;;) {
        struct ifaddrs *ifs;
        if (getifaddrs(&ifs)) {sleep(1);continue;}
        int out=open_output(ifs,ntohl(base.s_addr)>>8);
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
                        forward_packet(out,frame,header->caplen);
                }
                if(time(NULL)!=reported) {status(n);reported=time(NULL);}
            }
        }
        for(int i=0;i<n;i++) pcap_close(taps[i].capture);
        if(out>=0) close(out);
        if(!n) sleep(1);
    }
}
