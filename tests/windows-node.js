const assert=require('node:assert/strict');
const net=require('node:net');
const {createInterface}=require('node:readline');
const {WindowsNode}=require('../src/windows-node');
const {Network}=require('../src/network');
const {ZEROTIER_VERSION}=require('../src/installer');

async function testSupervisor() {
  const events=[], commands=[];
  const token='testonly0123456789abc';
  let boots=0;
  const node=new WindowsNode(event=>events.push(event), (port,hello,ack,exit)=>{
    boots++;
    const socket=net.connect(port,'127.0.0.1',()=>socket.write(hello+'\r\n'));
    const lines=createInterface({input:socket});
    lines.once('line',proof=>{
      assert.equal(proof,ack);
      socket.write('READY 123 15555 '+token+'\r\n');
      lines.on('line',command=>{
        commands.push(command);
        if (command==='force') socket.write('ERROR relay-disabled\r\n');
        else socket.write('READY 124 15556 '+token+'\r\n');
      });
    });
    socket.once('close',()=>exit(0));
  });
  await Promise.all([node.start(),node.start()]);
  assert.deepEqual(node.endpoint,{pid:123,port:15555,token});
  await assert.rejects(node.restart('force'),/已禁用/);
  assert.equal(node.endpoint.pid,123);
  await node.restart();
  assert.equal(node.endpoint.port,15556);
  assert.deepEqual(commands,['force','restart']);
  assert.equal(boots,1);
  await node.stop();
  assert.equal(node.endpoint,undefined);
  assert(!events.join().includes(token));
  let sendFailure;
  const failed=new WindowsNode(()=>{},(port,hello,ack,exit)=>{
    const socket=net.connect(port,'127.0.0.1',()=>socket.write(hello+'\n'));
    const lines=createInterface({input:socket});
    lines.once('line',proof=>{
      assert.equal(proof,ack);
      socket.write('READY 123 15555 '+token+'\n');
      sendFailure=()=>socket.write('FAILED running 17\n');
    });
    socket.once('close',()=>exit(1));
  });
  await failed.start();
  sendFailure();
  await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('Lost process was still marked ready')),1000);
    failed.session.done.promise.then(()=>{clearTimeout(timeout);resolve();});
  });
  assert.equal(failed.endpoint,undefined);
  assert.match(failed.failure.message,/进程退出码 17/);
  await failed.stop();
  const denied=new WindowsNode(()=>{},(_port,_hello,_ack,exit)=>exit(1223));
  await assert.rejects(denied.start(),/取消/);
  await denied.stop();
}

async function testJoinRetries() {
  const id='0123456789abcdef';
  let onlineChecks=0, sends=0, registered=false, saved;
  const network=new Network(async(method,path)=>{
    if (path==='/status') return {version:ZEROTIER_VERSION,online:++onlineChecks>=2};
    if (method==='GET' && path==='/network') return registered?[{id,status:'ACCESS_DENIED'}]:[];
    if (method==='POST' && path==='/network/'+id) {
      registered=true;
      sends++;
      throw Object.assign(new Error('reply lost'),{code:'ECONNRESET'});
    }
    assert.fail(method+' '+path);
  },async value=>{saved=value;},{},true);
  await network.join(id);
  assert.equal(sends,1);
  assert.equal(onlineChecks,2);
  assert.equal(saved.room.existingNetwork,false);
  assert.equal((await network.snapshot({includePeers:false})).network.status,'ACCESS_DENIED');
}

(async()=>{
  await testSupervisor();
  await testJoinRetries();
  console.log('PASS: Windows 进程握手、取消授权、重启、保留中继设置、上线与入房分别重试');
})().catch(error=>{console.error(error);process.exitCode=1;});
