const crypto = require('node:crypto');
const os = require('node:os');
const {isIPv4} = require('node:net');
const {nickname} = require('../room-profiles');

const header = 'C6E1.';
const publicPrefix = Buffer.from('302a300506032b6570032100','hex');
const entries = [
  '183.230.36.171:11010',
  'easytier.weiai.org.cn:11010',
  'et.sumnight.top:11010'
];
const hash = value => crypto.createHash('sha256').update(value).digest();
const encode = value => Buffer.from(value).toString('base64url');
function decode(value, bytes) {
  if (typeof value !== 'string' || value.length > 256 || !/^[\w-]+$/.test(value)) throw new Error('邀请码格式无效');
  const result = Buffer.from(value, 'base64url');
  if (encode(result) !== value || (bytes && result.length !== bytes)) throw new Error('邀请码数据无效');
  return result;
}
function subnet(secret) {
  const bytes = hash(secret);
  return '10.' + (32 + bytes[0] % 192) + '.' + bytes[1];
}
function collision(prefix, interfaces) {
  const base=prefix.split('.').reduce((n,b)=>n*256+Number(b),0)*256;
  return Object.values(interfaces).flat().some(row=>{
    if (!row || row.internal || !isIPv4(row.address) || !isIPv4(row.netmask)) return false;
    const num=s=>s.split('.').reduce((n,b)=>n*256+Number(b),0);
    const mask=(num(row.netmask) & 0xffffff00)>>>0;
    return (base & mask)===(num(row.address) & mask);
  });
}
function createRoom(name, interfaces=os.networkInterfaces()) {
  const label = nickname(name) || '文明 VI';
  const keys = crypto.generateKeyPairSync('ed25519');
  for (let i=0;i<64;i++) {
    const secret = crypto.randomBytes(24).toString('base64url');
    if (!collision(subnet(secret),interfaces)) return {
      secret, name:label, hostKey:encode(keys.publicKey.export({format:'der',type:'spki'}).subarray(-32)),
      privateKey:encode(keys.privateKey.export({format:'der',type:'pkcs8'})), personal:false, all:false, revision:0
    };
  }
  throw new Error('找不到可用的房间网段，请检查本机 VPN 路由');
}
function invite(room) {
  return header+[room.secret,room.hostKey,encode(room.name),room.all?'1':'0'].join('.');
}
function joinRoom(code) {
  const value=String(code || '').trim();
  if (!value.startsWith(header) || value.length>512) throw new Error('请输入这个版本生成的 C6E1 邀请码');
  const parts=value.slice(header.length).split('.');
  if(parts.length!==4 || !/^[01]$/.test(parts[3])) throw new Error('邀请码格式无效');
  const [secret,hostKey,name,all]=parts;
  decode(secret,24);decode(hostKey,32);
  return {secret,hostKey,name:nickname(decode(name).toString()) || '文明 VI',all:all==='1',personal:false,revision:-1};
}
function hostMessage(room, body) {return Buffer.from('civ6-policy-v1/'+room.secret+'/'+body);}
function signPolicy(room, name) {
  const label=encode(nickname(name) || '玩家');
  const body=[room.revision,Number(room.all),label].join('.');
  const key=crypto.createPrivateKey({key:decode(room.privateKey),format:'der',type:'pkcs8'});
  return 'H.'+body+'.'+encode(crypto.sign(null,hostMessage(room,body),key));
}
function verifyPolicy(room, value) {
  try {
    const [role,rev,mode,label,sig,...rest]=value.split('.');
    if(role!=='H' || rest.length || !/^\d{1,15}$/.test(rev) || !/^[01]$/.test(mode)) return null;
    const key=crypto.createPublicKey({key:Buffer.concat([publicPrefix,decode(room.hostKey,32)]),type:'spki',format:'der'});
    if (!crypto.verify(null,hostMessage(room,[rev,mode,label].join('.')),key,decode(sig,64))) return null;
    return {name:nickname(decode(label).toString()),host:true,all:mode==='1',revision:Number(rev)};
  } catch {return null;}
}
function peerName(name) {
  let label='C6-';
  for(const c of nickname(name)||'玩家') {
    if(Buffer.byteLength(label+c)>31)break;
    label+=c;
  }
  return label;
}
function config(room, name, rpc, instance, platform=process.platform) {
  const base=subnet(room.secret);
  const relay=room.all || room.personal;
  const q=JSON.stringify;
  const peers=entries.flatMap(host=>relay?['tcp://'+host]:['udp://'+host,'tcp://'+host]);
  return [
    'instance_id = '+q(instance), 'instance_name = "civ6-lan"',
    'hostname = '+q(peerName(name)), 'ipv4 = '+q(base+(room.privateKey?'.1/24':'.0/24')),
    'dhcp = '+!room.privateKey, 'listeners = ["udp://0.0.0.0:0","tcp://0.0.0.0:0"]',
    'rpc_portal = '+q('127.0.0.1:'+rpc),'[network_identity]',
    'network_name = '+q('civ6-'+hash(room.secret).toString('hex').slice(0,24)), 'network_secret = '+q(room.secret),
    ...peers.map(uri=>'[[peer]]\nuri = '+q(uri)),
    '[flags]','disable_p2p = '+Boolean(relay),'enable_udp_broadcast_relay = '+(platform==='win32'),
    'relay_network_whitelist = ""','disable_upnp = true','default_protocol = '+q(relay?'tcp':'udp')
  ].join('\n')+'\n';
}
module.exports={createRoom,joinRoom,invite,subnet,collision,config,peerName,signPolicy,verifyPolicy};
