const assert = require('node:assert/strict');
const {ConnectionDiagnostics} = require('../src/connection-diagnostics');

async function test() {
  const room = {id:'0123456789abcdef',host:false,nickname:'private nickname'};
  let available=true, active=true, inspections=0;
  const monitor = new ConnectionDiagnostics(async (method,route)=>{
    assert.equal(method,'GET');
    if (!available) throw Object.assign(new Error('private error details'),{code:'ECONNREFUSED'});
    if (route==='/status') return {
      address:'abcdef0123',version:'1.12.2',online:true,tcpFallbackActive:active,
      config:{settings:{forceTcpRelay:true},notExported:'private configuration'}
    };
    if (route==='/network') return [{nwid:room.id,status:'REQUESTING_CONFIGURATION',assignedAddresses:[]}];
    if (route==='/peer') return [{address:room.id.slice(0,10),latency:-1,paths:[{active:false,address:'192.0.2.1'}]}];
    assert.fail('Unexpected API request');
  },()=>room,async()=>({state:'Running',processId:++inspections}));

  monitor.mark('enable-forced-relay');
  const online=await monitor.sample();
  assert.deepEqual(online.zeroTier,{version:'1.12.2',online:true,forced:true,active:true,hasCustomRelay:false});
  assert.equal(online.room.status,'REQUESTING_CONFIGURATION');
  assert.deepEqual(online.hostPeer,{known:true,activeDirectPaths:0,latencyMs:null});
  await monitor.sample();
  assert.equal(inspections,1);

  active=false;
  const disconnected=await monitor.sample();
  assert.equal(disconnected.zeroTier.forced,true);
  assert.equal(disconnected.zeroTier.active,false);
  assert.equal(disconnected.windowsService.state,'Running');

  available=false;
  const report=await monitor.report();
  assert.deepEqual(report.current.apiError,{code:'ECONNREFUSED',httpStatus:undefined});
  assert.equal(inspections,3);
  assert(report.history.includes(disconnected));
  const json=JSON.stringify(report);
  assert(!/private |192\.0\.2\.1/.test(json));

  console.log('PASS: 区分中继断开与本机 API 不可用、断线时导出历史、保持强制中继配置');
}

test().catch(error=>{console.error(error);process.exitCode=1;});
