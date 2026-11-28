const {execFile} = require('node:child_process');
const {promisify} = require('node:util');

const exec = promisify(execFile);

// Only retain counts for this daemon and the built-in ZeroTier 1.12.2 relay.
function relaySocketCounts(output,pid) {
  let owner=-1;
  const counts={};
  for (const line of output.split('\n')) {
    const fields=line.trim().replace(/(Local|Foreign) Address/g,'$1Address').split(/\s+/);
    if (fields[0]==='Proto') {
      owner=fields.findIndex(name=>name==='process:pid' || name==='pid');
    } else if (owner>=0 && fields[0]==='tcp4' && fields[4]==='204.80.128.1.443'
      && fields[owner]?.split(':').at(-1)===String(pid) && /^[A-Z0-9_]+$/.test(fields[5])) {
      counts[fields[5]]=(counts[fields[5]] || 0)+1;
    }
  }
  return owner>=0 ? counts : undefined;
}

async function inspectMacRelay(zeroTier) {
  if (process.platform!=='darwin') return;
  const options={timeout:3000,maxBuffer:4*1024*1024};
  try {
    const {stdout}=await exec('/bin/launchctl',['print','system/com.zerotier.one'],options);
    const service={state:/^\s*state = ([\w -]+)$/m.exec(stdout)?.[1],
      pid:Number(/^\s*pid = (\d+)$/m.exec(stdout)?.[1]) || undefined};
    if (service.pid && zeroTier?.forced && !zeroTier.hasCustomRelay) {
      try {
        const sockets=await exec('/usr/sbin/netstat',['-anv','-p','tcp'],options);
        service.defaultRelayTcpStates=relaySocketCounts(sockets.stdout,service.pid);
      } catch { service.socketTableUnavailable=true; }
    }
    return service;
  } catch { return {unavailable:true}; }
}

module.exports={inspectMacRelay,relaySocketCounts};
