const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {execFile} = require('node:child_process');
const run = require('node:util').promisify(execFile);
const releases = require('../src/overlay/releases.json');

async function digest(file) {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

async function prepare(platform = process.platform, arch = process.arch) {
  const key = platform + '-' + arch;
  const spec = releases[key];
  if (!spec) throw new Error('不支持此平台 ' + key);
  const root = path.resolve(__dirname, '../dist/overlay-tools');
  const dest = path.join(root, key);
  await fs.mkdir(root, {recursive:true});
  const scratch = await fs.mkdtemp(path.join(root, '.prepare-'));
  try {
    const archive = process.env.CIV6_OVERLAY_ARCHIVE || path.join(scratch, 'release.zip');
    const expected = Object.entries(spec.files);
    const ready = await Promise.all(expected.map(async ([name, hash]) =>
      (await digest(path.join(dest, name)).catch(() => '')) === hash));
    if (!ready.every(Boolean)) {
      if (!process.env.CIV6_OVERLAY_ARCHIVE) {
        await run(process.platform === 'win32' ? 'curl.exe' : 'curl', ['-fLsS','--retry','2','--max-time','240','-o',archive,spec.url]);
      }
      if (await digest(archive) !== spec.sha256) throw new Error('EasyTier 发布包校验失败');
      const unpack = path.join(scratch, 'unpack');
      await fs.mkdir(unpack);
      await run(process.platform === 'win32' ? 'tar.exe' : '/usr/bin/unzip', process.platform === 'win32'
        ? ['-xf',archive,'-C',unpack] : ['-q',archive,'-d',unpack]);
      const [folder] = await fs.readdir(unpack);
      await fs.mkdir(dest, {recursive:true});
      for (const [name, hash] of expected) {
        const source = path.join(unpack,folder,name);
        if (await digest(source) !== hash) throw new Error('EasyTier 文件校验失败 ' + name);
        await fs.copyFile(source,path.join(dest,name));
        if (platform === 'darwin') await fs.chmod(path.join(dest,name),0o755);
      }
    }
    if (platform === 'darwin') {
      await run('/usr/bin/clang',['-arch',arch === 'arm64' ? 'arm64' : 'x86_64','-mmacosx-version-min=11.0','-Wall','-Wextra','-Werror','-O2',
        path.resolve(__dirname,'../native/mac-discovery.c'),'-lpcap','-o',path.join(dest,'mac-discovery')]);
    }
    return dest;
  } finally {
    await fs.rm(scratch,{recursive:true,force:true});
  }
}
if (require.main === module) prepare().catch(e => {console.error(e.message); process.exitCode=1;});
module.exports = {prepare};
