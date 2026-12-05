const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {readDiscovery,discoveryReport}=require('../src/overlay/discovery');

async function run() {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'civ6-discovery-test-'));
  const session={instance:'one',startedAtMs:1,snapshotPath:path.join(dir,'snapshot.json')};
  try {
    const empty=await readDiscovery(session);
    assert.equal(discoveryReport(empty).coverage,'unavailable');
    const fixture={updatedAtMs:2000,lanInterfaces:1,roomInterfaces:1,total:257,
      events:Array.from({length:256},()=>({stage:'room-rx',fingerprint:'019abcde'}))};
    await fs.writeFile(session.snapshotPath,'\uFEFF'+JSON.stringify(fixture));
    const sample=await readDiscovery(session,empty);
    const report=discoveryReport(sample,2500);
    assert.equal(report.coverage,'observing');
    assert.equal(report.overwritten,1);
    assert.equal(report.stages['room-rx'],256);
    assert.equal(discoveryReport(sample,10000).coverage,'stale');
    assert.equal(discoveryReport({...sample,roomInterfaces:0},2500).coverage,'partial');
    await fs.unlink(session.snapshotPath);
    const lost=await readDiscovery(session,sample);
    assert.equal(discoveryReport(lost,2500).coverage,'stale');
    assert.equal(lost.events.length,256);
    const next=await readDiscovery({...session,instance:'two'},lost);
    assert.equal(discoveryReport(next).events.length,0);
    console.log('PASS: discovery export, coverage, retention and session isolation');
  } finally {await fs.rm(dir,{recursive:true,force:true});}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
