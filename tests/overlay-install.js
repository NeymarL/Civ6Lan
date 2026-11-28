const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {installTools}=require('../src/overlay/install');
const {digest}=require('../src/overlay/launcher');

async function test(){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'civ6-install-test-'));
  const target=path.join(dir,'installed');
  const files={core:digest('core'),cli:digest('cli')};
  const installed=[];
  const run=()=>installTools(dir,target,files,s=>{if(s.phase==='install')installed.push(s.name);});
  try{
    for(const name of Object.keys(files))await fs.writeFile(path.join(dir,name),name);
    await run();await run();assert.deepEqual(installed,['core','cli']);
    await fs.writeFile(path.join(target,'cli'),'损坏');await run();
    assert.equal(await fs.readFile(path.join(target,'cli'),'utf8'),'cli');
    await fs.unlink(path.join(target,'core'));await fs.writeFile(path.join(dir,'core'),'错误版本');
    await assert.rejects(run,/校验失败/);
    assert.deepEqual(await fs.readdir(target),['cli']);
    await fs.writeFile(path.join(dir,'core'),'core');await run();
    console.log('PASS: EasyTier 首次安装、重复启动、损坏修复及失败重试');
  }finally{await fs.rm(dir,{recursive:true,force:true});}
}
test().catch(e=>{console.error(e);process.exitCode=1;});
