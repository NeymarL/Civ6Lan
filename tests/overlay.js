const assert=require('node:assert/strict');
const {createRoom,joinRoom,invite,subnet,collision,signPolicy,verifyPolicy,config}=require('../src/overlay/room');
const {Controller}=require('../src/overlay/controller');
async function test(){
  const host=createRoom('测试房',{}), guest=joinRoom(invite(host));
  assert.equal(guest.secret,host.secret);assert.equal(guest.name,host.name);assert.ok(!guest.privateKey);
  assert.throws(()=>joinRoom('CIV6-0123456789abcdef'));
  assert.throws(()=>joinRoom(invite(host)+'.more'));
  const label=signPolicy(host,'房主');
  assert.equal(verifyPolicy(guest,label).name,'房主');
  assert.equal(verifyPolicy(guest,label.replace('.0.0.','.1.1.')),null);
  assert.equal(verifyPolicy(createRoom('别的房间',{}),label),null);
  const base=subnet(host.secret), ip=base+'.3', interfaces=()=>({utun4:[{address:ip,netmask:'255.255.255.0'}]});
  assert.ok(collision(base,interfaces()));
  assert.match(config(host,'玩家',12345,'id','win32'),/enable_udp_broadcast_relay = true/);
  assert.match(config({...guest,personal:true},'玩家',12345,'id'),/disable_p2p = true/);
  let starts=0,stops=0,saved,sample={ip,self:'3',peers:[]};
  let policyPayload=label;
  const c=new Controller({policy:{close(){},sync:async r=>verifyPolicy(r,policyPayload)},save:async m=>{saved=m;},interfaces,readState:async()=>sample,launch:async()=>{
    starts++;return {done:Promise.resolve(),stop:async()=>{stops++;}};
  }});
  await c.enter(guest,'客人');await c.tick();
  assert.equal(c.snapshot().ip,ip);
  await assert.rejects(()=>c.mode('all',true));
  const forced=signPolicy({...host,revision:1,all:true},'房主');
  policyPayload=forced;sample.peers=[{id:'1',hostname:'C6-房主',ipv4:base+'.1',cost:'relay(2)'}];
  await c.tick();await c.tick();
  assert.equal(starts,2);assert.equal(stops,1);assert.equal(saved.room.all,true);
  assert.equal(c.snapshot().peers[0].path,'中继转发');
  assert.ok(!JSON.stringify(c.snapshot()).includes(guest.secret));
  policyPayload=label;await c.tick();assert.equal(saved.room.all,true);
  await c.leave();assert.equal(stops,2);assert.equal(saved.room,null);
  console.log('EasyTier room lifecycle, signed host policy and diagnostics OK');
}
test().catch(e=>{console.error(e);process.exitCode=1;});
