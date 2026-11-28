const http=require('node:http');
const {isIPv4}=require('node:net');
const {subnet,signPolicy,verifyPolicy}=require('./room');
const port=49176;

class RoomPolicy {
  close() {
    this.server?.close();this.server?.closeAllConnections();
    this.server=null;this.address=null;this.payload=null;
  }
  async sync(room,name,ip) {
    if(!isIPv4(ip)||!ip.startsWith(subnet(room.secret)+'.')){this.close();return null;}
    if(!room.privateKey){
      this.close();
      return new Promise(resolve=>{
        const req=http.get({host:subnet(room.secret)+'.1',port,path:'/room-policy',localAddress:ip,
          agent:false,signal:AbortSignal.timeout(1000)},res=>{
          let body='';res.setEncoding('utf8');
          res.on('data',part=>{body+=part;if(body.length>512)res.destroy();});
          res.on('error',()=>resolve(null));res.on('aborted',()=>resolve(null));
          res.on('end',()=>resolve(res.statusCode===200?verifyPolicy(room,body):null));
        });
        req.on('error',()=>resolve(null));
      });
    }
    if(this.address===ip)return null;
    this.close();this.payload=signPolicy(room,name);
    const server=http.createServer({requestTimeout:2500,headersTimeout:2500,maxHeaderSize:1024},(req,res)=>{
      if(req.method!=='GET'||req.url!=='/room-policy'||!req.socket.remoteAddress?.startsWith(subnet(room.secret)+'.'))
        return res.writeHead(404).end();
      res.writeHead(200,{'Content-Type':'text/plain','Connection':'close'}).end(this.payload);
    });
    this.server=server;this.address=ip;server.maxConnections=16;
    server.on('error',()=>{if(this.server===server)this.close();});
    server.listen(port,ip);
    return null;
  }
}
module.exports={RoomPolicy};
