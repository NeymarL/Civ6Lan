const byId=id=>document.getElementById(id);
let state,busy=false,polling=false;
function show(message) {byId('notice').textContent=message;byId('notice').hidden=!message;}
function draw(s) {
  state=s;const room=s.room;
  byId('phase').textContent=s.phase;
  byId('lobby').hidden=Boolean(room);byId('room').hidden=!room;
  const invite=byId('roomInvite');
  if(invite.textContent!==s.invitation)invite.textContent=s.invitation;
  if(room){
    byId('roomName').textContent=room.name;
    byId('address').textContent='本机虚拟 IP　'+(s.ip||'等待分配');
    byId('personal').textContent=(room.personal?'关闭':'开启')+'个人增强连接';
    byId('all').textContent=(room.all?'关闭':'开启')+'全员增强连接';
    byId('all').hidden=!room.host;
    byId('discovery').textContent=s.stats?'找房广播 · 监听接口 '+s.stats.taps+' · 已捕获 '+s.stats.captured+' · 已转发 '+s.stats.forwarded+' · 失败 '+s.stats.failed+(s.stats.failed && s.stats.last_errno?'（错误 '+s.stats.last_errno+(s.stats.last_error?': '+s.stats.last_error:'')+'）':'')
      :s.ip?'游戏发现使用房间虚拟网卡，请在游戏内刷新列表。':'正在等待房间虚拟网卡';
    const lastMeasured=Math.max(0,...s.peers.map(p=>p.quality?.measuredAt||0));
    byId('measuredAt').textContent=lastMeasured?'上次测量 '+new Date(lastMeasured).toTimeString().slice(0,8):'';
    byId('peers').replaceChildren(...s.peers.map(peer=>{
      const tr=document.createElement('tr');
      const q=peer.quality;
      const ms=v=>v==null?'—':v.toFixed(1)+' ms';
      const transport=peer.transport && peer.transport!=='-'?' · '+peer.transport:'';
      for(const value of [peer.name+(peer.host?'（房主）':''),peer.ip,peer.path+transport,q?ms(q.rtt):peer.latency==='-'?'—':peer.latency,q?ms(q.jitter):'—',q?q.loss.toFixed(0)+'%':peer.loss==='-'?'—':peer.loss]){
        const td=document.createElement('td');td.textContent=value;tr.append(td);
      }return tr;
    }));
  }
  for(const button of document.querySelectorAll('main > section button'))button.disabled=busy;
  byId('personal').disabled=busy||Boolean(room?.all);
  byId('measure').disabled=busy||!s.ip||!s.peers.some(p=>!p.self);
}
function confirmAction(message) {
  const dialog=byId('confirm');byId('question').textContent=message;dialog.returnValue='cancel';
  return new Promise(resolve=>{dialog.addEventListener('close',()=>resolve(dialog.returnValue==='ok'),{once:true});dialog.showModal();});
}
async function act(action,...args){
  if(busy)return;
  busy=true;show('');if(state)draw(state);
  try{state=await window.rooms[action](...args);if(action==='copy')show('邀请码已复制，请仅发给要加入房间的朋友。');}
  catch(e){show(e.message.replace(/^Error invoking remote method .*?Error: /,''));state=await window.rooms.state();}
  finally{busy=false;if(state)draw(state);}
}
byId('create').onclick=()=>act('create',byId('title').value);
byId('join').onclick=()=>act('join',byId('code').value);
for(const id of ['copy','measure','steam','diagnostics'])byId(id).onclick=()=>act(id);
byId('reconnect').onclick=async()=>{if(!state.running||await confirmAction('重新连接可能中断当前对局，继续吗？'))await act('reconnect');};
byId('leave').onclick=async()=>{if(await confirmAction('退出将断开本机房间网络，继续吗？'))await act('leave');};
for(const scope of ['all','personal'])byId(scope).onclick=async()=>{
  if(await confirmAction(scope==='all'?'切换后，已连接的成员将重新连接，可能中断游戏。':'切换后，本机将重新连接，可能中断游戏。'))await act('mode',scope,!state.room[scope]);
};
async function poll(){
  if(busy||polling)return;polling=true;
  try{const s=await window.rooms.state();if(!busy)draw(s);}catch(e){show(e.message);}finally{polling=false;}
}
poll();setInterval(poll,1500);
