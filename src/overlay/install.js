const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {digest} = require('./launcher');

async function installTools(source, target, files, progress) {
  await fs.mkdir(target, {recursive:true, mode:0o700});
  const entries = Object.entries(files);
  for (const [index,[name,hash]] of entries.entries()) {
    const dest = path.join(target,name);
    progress({phase:'check',name,done:index,total:entries.length});
    let existing;
    try {existing = await fs.readFile(dest);} catch (e) {if(e.code!=='ENOENT') throw e;}
    if (!existing || digest(existing)!==hash) {
      progress({phase:'install',name,done:index,total:entries.length});
      const temp = path.join(target,'.install-'+randomUUID());
      try {
        await fs.copyFile(path.join(source,name),temp);
        if (digest(await fs.readFile(temp))!==hash) throw new Error('安装包中的 '+name+' 校验失败，请重新安装应用。');
        if(process.platform!=='win32') await fs.chmod(temp,0o700);
        await fs.rename(temp,dest);
      } finally {await fs.rm(temp,{force:true});}
    } else if(process.platform!=='win32') await fs.chmod(dest,0o700);
    progress({phase:'ready',name,done:index+1,total:entries.length});
  }
}
module.exports={installTools};
