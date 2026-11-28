// Two actual cores exchange the same identity and policy that the app consumes.
// No TUN, elevated privileges or public rendezvous service is needed.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const net=require('node:net');
const {spawn}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const {createRoom,joinRoom,invite,config,subnet}=require('../src/overlay/room');
const {readState}=require('../src/overlay/launcher');
async function free(){
  const s=net.createServer();
  await new Promise((res,rej)=>s.once('error',rej).listen(0,'127.0.0.1',res));
  const port=s.address().port;await new Promise(res=>s.close(res));return port;
}
async function main(){
  const source=path.resolve('dist','overlay-tools',process.platform+'-'+process.arch);
  const bin=path.join(source,'easytier-core'+(process.platform==='win32'?'.exe':''));
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'c6-loop-'));
  const children=[],sessions=[];
  try{
    const host=createRoom('双节点验证',{});host.all=true;host.revision=2;
    const guest=joinRoom(invite(host));
    const listener=await free();
    for(const [i,room] of [host,guest].entries()){
      const rpc=await free(), instance=crypto.randomUUID();
      let conf=config(room,i?'客人':'房主',rpc,instance);
      conf=conf.replace(/^listeners = .*$/m,'listeners = ["tcp://127.0.0.1:'+(i?0:listener)+'"]')
        .replace(/\[\[peer\]\]\nuri = "[^"]+"\n/g,i?'[[peer]]\nuri = "tcp://127.0.0.1:'+listener+'"\n':'');
      const file=path.join(dir,i+'.toml');await fs.writeFile(file,conf,{mode:0o600});
      const proc=spawn(bin,['-c',file,'--rpc-portal','127.0.0.1:'+rpc,'--no-tun','--disable-ipv6','--disable-udp-hole-punching','--disable-tcp-hole-punching'],{stdio:'ignore'});
      children.push(proc);sessions.push({rpc,instance,source});
    }
    let state;
    for(let i=0;i<30;i++){
      await delay(500);
      try {state=await readState(sessions[1]);}catch{continue;}
      if(state.peers.some(p=>p.hostname==='C6-房主') && state.ip && !state.ip.endsWith('.0'))break;
    }
    assert.ok(state,'未能连接核心 RPC');
    assert.ok(state.peers.some(p=>p.hostname==='C6-房主'),'房主未出现在访客的成员列表');
    assert.ok(state.ip.startsWith(subnet(host.secret)+'.'));assert.ok(!state.ip.endsWith('.0')&&!state.ip.endsWith('.1'));
    console.log('两个真实 EasyTier 核心已互见，访客取得独立 IP。');
  } finally {
    await Promise.all(children.map(p=>p.exitCode!==null||p.signalCode?null:new Promise(res=>{p.once('exit',res);p.kill();})));
    await fs.rm(dir,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
