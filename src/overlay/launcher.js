const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const crypto=require('node:crypto');
const {spawn,execFile}=require('node:child_process');
const run=require('node:util').promisify(execFile);
const releases=require('./releases.json');
const {subnet,config}=require('./room');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const sh = s => "'"+s.replaceAll("'","'\\''")+"'";
const ps = s => "'"+s.replaceAll("'","''")+"'";
const encoded = script => Buffer.from(script,'utf16le').toString('base64');
const powershell=()=>path.win32.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');

function macSupervisor({source,hashes,marker,instance,prefix,rpc,configHash}) {
  const lines=[
    'set -eu','umask 077','PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH',
    'test -d '+sh(marker)+' || exit 0','cd /private/var/run',
    'mkdir -m 755 civ6-'+instance,'cd civ6-'+instance,
    'core=; relay=','cleanup(){ [ -z "$relay" ] || kill "$relay" 2>/dev/null || :; [ -z "$core" ] || kill "$core" 2>/dev/null || :; wait || :; cd ..; rm -rf civ6-'+instance+'; }',
    'trap cleanup EXIT','trap "exit 1" HUP INT TERM'
  ];
  for (const name of ['easytier-core','mac-discovery']) {
    lines.push('cp '+sh(path.join(source,name))+' '+name,
      'test "$(shasum -a 256 '+name+' | cut -d\' \' -f1)" = '+sh(hashes[name]),
      'chmod 700 '+name);
  }
  lines.push('cp '+sh(path.join(marker,'room.toml'))+' room.toml','chmod 600 room.toml',
    'test "$(shasum -a 256 room.toml | cut -d\' \' -f1)" = '+sh(configHash),
    '/usr/bin/env -i PATH="$PATH" HOME=/var/root ./easytier-core -c room.toml --rpc-portal 127.0.0.1:'+rpc+' >/dev/null 2>&1 & core=$!',
    '(umask 022; exec ./mac-discovery '+sh(prefix+'.0')+' '+process.getuid()+') >/dev/null 2>&1 & relay=$!',
    'while test -d '+sh(marker)+' && kill -0 '+process.pid+' 2>/dev/null; do kill -0 "$core" 2>/dev/null || exit 1; sleep 1; done');
  return lines.join('\n');
}

function windowsSupervisor({source,hashes,marker,instance,rpc,configHash,prefix,observerHash,readerSid}) {
  const lines=["$ErrorActionPreference='Stop'",
    "$dir=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) "+ps('Civ6Room-'+instance),
    'if (!(Test-Path -LiteralPath '+ps(marker)+')) {exit}',
    '$null=New-Item -ItemType Directory -Path $dir', 'try {',
    // The configuration contains the room secret. Only the elevated account and SYSTEM need access.
    '& "$env:SystemRoot\\System32\\icacls.exe" $dir /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" | Out-Null',
    "if ($LASTEXITCODE) {throw 'ACL'}"];
  for (const [name,hash] of [...Object.entries(hashes).filter(([name])=>name!=='easytier-cli.exe'),['room.toml',configHash]]) {
    lines.push('$f=Join-Path $dir '+ps(name), 'Copy-Item -LiteralPath '+ps(path.join(name==='room.toml'?marker:source,name))+' -Destination $f',
      'if ((Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash -ne '+ps(hash)+") {throw 'integrity'}");
  }
  lines.push("Get-ChildItem Env:ET_* | Remove-Item","$env:PATH=$env:SystemRoot+'\\System32;'+$env:SystemRoot",
    "$core=Start-Process (Join-Path $dir 'easytier-core.exe') -WorkingDirectory $dir -ArgumentList '-c','room.toml','--rpc-portal','127.0.0.1:"+rpc+"' -WindowStyle Hidden -PassThru",
    ...(observerHash && readerSid ? [
      // Only this user can read the observer snapshots. Elevated writes stay in Program Files.
      'try {',
      "$diag=New-Item -ItemType Directory -Path (Join-Path $dir 'diagnostics')",
      '& "$env:SystemRoot\\System32\\icacls.exe" $diag.FullName /grant '+ps('*'+readerSid+':(OI)(CI)RX')+' | Out-Null',
      "if ($LASTEXITCODE) {throw 'diagnostic ACL'}",
      "$cs=Join-Path $dir 'windows-discovery.cs'",
      'Copy-Item -LiteralPath '+ps(path.join(marker,'windows-discovery.cs'))+' -Destination $cs',
      'if ((Get-FileHash -LiteralPath $cs -Algorithm SHA256).Hash -ne '+ps(observerHash)+") {throw 'diagnostic integrity'}",
      "Add-Type -Path $cs -ReferencedAssemblies 'System.dll','System.Core.dll','System.Web.Extensions.dll'",
      '$observer=[Civ6Discovery]::new('+ps(prefix+'.0')+',$diag.FullName)',
      '} catch {if ($diag) { @{error=$_.Exception.Message} | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $diag.FullName "discovery.json") }}'
    ] : []),
    'while ((Test-Path -LiteralPath '+ps(marker)+') -and (Get-Process -Id '+process.pid+' -ErrorAction SilentlyContinue)) {if ($core.HasExited) {throw "core"}; Start-Sleep -Milliseconds 500}',
    '} finally {if ($observer) {$observer.Stop()}; if ($core -and !$core.HasExited) {$core.Kill(); $core.WaitForExit()}; Remove-Item -LiteralPath $dir -Force -Recurse}');
  return lines.join('\n');
}
async function freePort() {
  const server=net.createServer();
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const port=server.address().port; await new Promise(resolve=>server.close(resolve)); return port;
}

async function launch(source,room,name,macHash) {
  const hashes={...releases[process.platform+'-'+process.arch]?.files};
  const mac=process.platform==='darwin';
  if (!hashes[mac?'easytier-core':'easytier-core.exe']) throw new Error('当前系统缺少对应的 EasyTier 核心');
  if (mac) hashes['mac-discovery']=macHash;
  for (const [file,expected] of Object.entries(hashes)) {
    if (digest(await fs.readFile(path.join(source,file)))!==expected) throw new Error('组网组件校验失败，请重新构建或安装应用');
  }
  const rpc=await freePort(), instance=crypto.randomUUID(), prefix=subnet(room.secret);
  const content=config(room,name,rpc,instance);
  const marker=await fs.mkdtemp(path.join(os.tmpdir(),'civ6-session-'));
  try {
    await fs.writeFile(path.join(marker,'room.toml'),content,{mode:0o600,flag:'wx'});
    const options={source,hashes,marker,instance,prefix,rpc,configHash:digest(content)};
    if (!mac) {
      const helper=await fs.readFile(path.join(__dirname,'windows-discovery.cs'));
      await fs.writeFile(path.join(marker,'windows-discovery.cs'),helper,{flag:'wx'});
      options.observerHash=digest(helper);
      const identity=await run(path.win32.join(process.env.SystemRoot,'System32','whoami.exe'),['/user','/fo','csv','/nh'],{windowsHide:true}).catch(()=>null);
      options.readerSid=identity?.stdout.match(/"((?:S-1-)[0-9-]+)"\s*$/i)?.[1];
    }
    const apple='on run argv\n do shell script ("/bin/sh -c " & quoted form of item 1 of argv) with administrator privileges\nend run';
    const command=mac?'/usr/bin/osascript':powershell();
    const script=mac?macSupervisor(options):windowsSupervisor(options);
    const args=mac?['-e',apple,'--',script]:['-NoProfile','-NonInteractive','-Command',
      "$ErrorActionPreference='Stop'; $p=Start-Process -FilePath "+ps(command)+" -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','"+encoded(script)+"'; exit $p.ExitCode"];
    const child=spawn(command,args,{stdio:'ignore',windowsHide:true});
    const snapshotPath=mac ? path.join('/private/var/run','civ6-'+instance,'discovery.json')
      : path.win32.join(process.env.ProgramFiles,'Civ6Room-'+instance,'diagnostics','discovery.json');
    const session={rpc,instance,marker,source,snapshotPath,startedAtMs:Date.now(),ended:false};
    session.done=new Promise(resolve=>{
      let settled=false;
      const finish=async()=>{if(settled)return; settled=true;session.ended=true;await fs.rm(marker,{recursive:true,force:true}).catch(()=>{});resolve();};
      child.once('error',finish);child.once('exit',finish);
    });
    session.stop=async()=>{await fs.rm(marker,{recursive:true,force:true});};
    return session;
  } catch(e) {await fs.rm(marker,{recursive:true,force:true});throw e;}
}
async function readState(session) {
  const cli=path.join(session.source,process.platform==='win32'?'easytier-cli.exe':'easytier-cli');
  async function query(args) {
    const {stdout}=await run(cli,['-p','127.0.0.1:'+session.rpc,'--no-trunc','-o','json',...args],{timeout:3000,maxBuffer:1024*1024,windowsHide:true});
    return JSON.parse(stdout);
  }
  const [node,peers]=await Promise.all([query(['node','info']),query(['peer','list'])]);
  if (node.inst_id!==session.instance || !Array.isArray(peers)) throw new Error('当前组网进程尚未就绪');
  const stats=process.platform==='darwin'?await fs.readFile('/private/var/run/civ6-'+session.instance+'/stats.json','utf8').then(JSON.parse).catch(()=>null):null;
  return {ip:String(node.ipv4_addr||'').split('/')[0],self:String(node.peer_id),peers,stats};
}
async function readDiagnostics(session) {
  if (!session || session.ended) return null;
  const cli=path.join(session.source,process.platform==='win32'?'easytier-cli.exe':'easytier-cli');
  async function query(args, json=true) {
    try {
      const {stdout}=await run(cli,['-p','127.0.0.1:'+session.rpc,'--no-trunc',...(json?['-o','json']:[]),...args],{timeout:3000,maxBuffer:1024*1024,windowsHide:true});
      return json ? JSON.parse(stdout) : stdout.trim();
    } catch (e) { return {error:e.message}; }
  }
  const [node,peers,routes,connectors]=await Promise.all([
    query(['node','info']),query(['peer','list']),query(['route','list']),query(['connector'],false)
  ]);
  const macStats=process.platform==='darwin'?await fs.readFile('/private/var/run/civ6-'+session.instance+'/stats.json','utf8').then(JSON.parse).catch(e=>({error:e.message})):null;
  return {node,peers,routes,connectors,macStats};
}
module.exports={launch,readState,readDiagnostics,digest,macSupervisor,windowsSupervisor};
