const {isIPv4}=require('node:net');
const {invite,subnet}=require('./room');
const {readDiscovery,discoveryReport}=require('./discovery');

class Controller {
  constructor({launch,readState,save,interfaces,policy}) {
    Object.assign(this,{launch,readState,save,interfaces,policy});
    this.quality=new (require('./quality').LinkQuality)();
    this.model={name:'',room:null};this.history=[];this.tail=Promise.resolve();
    this.reset('未进入房间');
  }
  serialize(task) {
    const result=this.tail.then(task);
    this.tail=result.catch(()=>{});
    return result;
  }
  reset(phase) {this.state={phase,ip:null,peers:[],stats:null,entry:false};}
  note(message) {
    if (this.history.at(-1)?.message===message) return;
    this.history.push({at:new Date().toISOString(),message});
    if(this.history.length>120)this.history.shift();
  }
  async persist(model) {await this.save(model);this.model=model;}
  async stop() {
    this.quality.clear();
    this.policy.close();
    const session=this.session;
    if(!session)return;
    await session.stop();
    this.session=null;
    // The privileged supervisor observes marker removal before releasing its TUN.
    // An unanswered OS prompt may outlive the UI but cannot start with the marker gone.
    let timeout;
    try {await Promise.race([session.done,new Promise(resolve=>{timeout=setTimeout(resolve,3000);})]);}
    finally {clearTimeout(timeout);}
  }
  async connect() {
    await this.stop();
    this.discovery=null;
    this.reset('准备房间网络');this.note('准备房间网络');
    try {
      this.session=await this.launch(this.model.room,this.model.name);
      this.started=Date.now();
      this.state.phase='等待系统授权或虚拟网卡';
    } catch(e) {this.reset('组网启动失败');this.note(this.state.phase);throw e;}
  }
  async enter(room,name) {
    if(this.model.room) throw new Error('请先退出当前房间');
    this.history=[];
    await this.persist({name,room});
    await this.connect();
  }
  async leave() {
    await this.stop();await this.persist({...this.model,room:null});
    this.reset('未进入房间');this.history=[];
  }
  async mode(scope,value) {
    const room=this.model.room;
    if(!room || typeof value!=='boolean' || !['personal','all'].includes(scope)) throw new Error('无效的增强连接设置');
    if(scope==='all' && !room.privateKey) throw new Error('只有房主可以切换全员增强连接');
    if(room[scope]===value) return;
    const next={...room,[scope]:value};
    if(scope==='all') next.revision++;
    await this.persist({...this.model,room:next});
    await this.connect();
  }
  async measure() {
    if(!this.session || !this.model.room) throw new Error('请先进入房间');
    await this.tick({forceQuality:true});
    this.note('已手动刷新延迟');
  }
  async refreshDiscovery() {
    if(this.session?.snapshotPath) this.discovery=await readDiscovery(this.session,this.discovery);
  }
  async exportDiscovery() {
    await this.refreshDiscovery();
    return discoveryReport(this.discovery);
  }
  async tick({forceQuality=false}={}) {
    const s=this.session, room=this.model.room;
    if(!s || !room)return;
    await this.refreshDiscovery();
    if(s.ended){this.session=null;this.reset('组网进程已退出，可重新连接');this.note(this.state.phase);return;}
    let sample;
    try {sample=await this.readState(s);}
    catch {
      this.reset(Date.now()-this.started>30000?'仍在等待网络组件，可重新连接':'等待系统授权或虚拟网卡');
      return;
    }
    const prefix=subnet(room.secret)+'.';
    const peers=[];
    for (const p of sample.peers) {
      const ip=String(p.ipv4||p.cidr||'').split('/')[0];
      if(!isIPv4(ip)||!ip.startsWith(prefix))continue;
      if(typeof p.hostname!=='string' || !p.hostname.startsWith('C6-'))continue;
      const self=String(p.id)===sample.self;
      peers.push({name:p.hostname.slice(3),host:ip===prefix+'1',ip,self,path:self?'本机':/p2p/i.test(p.cost)?'P2P 直连':/relay/i.test(p.cost)?'中继转发':String(p.cost),
        latency:p.lat_ms,loss:p.loss_rate,transport:p.tunnel_proto});
    }
    const ip=isIPv4(sample.ip)&&sample.ip.startsWith(prefix)&&Object.values(this.interfaces()).flat().some(v=>v?.address===sample.ip)?sample.ip:null;
    const policy=await this.policy.sync(room,this.model.name,ip);
    if(policy && !room.privateKey && policy.revision>room.revision) {
      const changed=policy.all!==room.all;
      await this.persist({...this.model,room:{...room,revision:policy.revision,all:policy.all}});
      if(changed){this.note('收到房主更新的全员增强连接设置');await this.connect();return;}
    }
    const qualityUpdate=this.quality.update(ip,peers,Date.now(),forceQuality);
    if(forceQuality) await qualityUpdate;
    const entry=sample.peers.some(p=>String(p.id)!==sample.self);
    const phase=!ip?'正在配置虚拟网卡':peers.some(p=>!p.self)?'已连接房间成员':entry?'已接入节点，等待房间成员':'网卡已就绪，正在连接节点';
    this.state={phase,ip,entry,peers,stats:sample.stats};this.note(phase);
  }
  get invitation() {return this.model.room ? invite(this.model.room) : '';}

  viewState() {return {...this.snapshot(),invitation:this.invitation};}

  snapshot() {
    const {room,name}=this.model;
    return {...this.state,name,running:Boolean(this.session&&!this.session.ended),
      room:room?{name:room.name,host:Boolean(room.privateKey),personal:room.personal,all:room.all}:null};
  }
}
module.exports={Controller};
