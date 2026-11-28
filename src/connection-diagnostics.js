const {execFile} = require('node:child_process');
const {win32} = require('node:path');
const {promisify} = require('node:util');
const {relayState} = require('./enhanced-connection');

const {inspectMacRelay}=require('./macos-relay-diagnostics');

const exec = promisify(execFile);
const INTERVAL_MS = 5000;
const HISTORY_MS = 15 * 60 * 1000;
// ZeroTier 1.12.2's built-in TCP fallback is 204.80.128.1/443.
const WINDOWS_SERVICE_QUERY = `
$service = Get-CimInstance Win32_Service -Filter "Name='ZeroTierOneService'" -ErrorAction Stop
if (!$service) { @{installed=$false} | ConvertTo-Json -Compress; exit }
$tcp = $null
$defaultRelay = $null
$nodeId = if ($managedPid) { $managedPid } else { $service.ProcessId }
if ($nodeId) {
  try {
    $connections = @(Get-NetTCPConnection -OwningProcess $nodeId -ErrorAction Stop)
    $tcp = @($connections | Where-Object {$_.State -ne 'Listen' -and $_.RemoteAddress -notmatch '^(127\.|::1$|::ffff:127\.)'} |
      Group-Object State | ForEach-Object { @{state=$_.Name;count=$_.Count} })
    $defaultRelay = @($connections | Where-Object {$_.RemoteAddress -in @('204.80.128.1','::ffff:204.80.128.1') -and $_.RemotePort -eq 443} |
      Group-Object State | ForEach-Object { @{state=$_.Name;count=$_.Count} })
  } catch {
    if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { $tcp = @(); $defaultRelay = @() }
  }
}
@{installed=$true;managedProcessId=$managedPid;state=$service.State;processId=$service.ProcessId;exitCode=$service.ExitCode;
  serviceExitCode=$service.ServiceSpecificExitCode;nonLoopbackTcpStates=$tcp;
  defaultRelayTcpStates=$defaultRelay} | ConvertTo-Json -Compress -Depth 4
`;

const WINDOWS_EVENT_QUERY = `
$start = (Get-Date).AddMinutes(-15)
$events = @(
  Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Service Control Manager';
    Id=7009,7011,7023,7024,7031,7034,7036;StartTime=$start} -ErrorAction SilentlyContinue |
    Where-Object {@($_.Properties | Where-Object {$_.Value -match '^ZeroTier'}).Count -gt 0} |
    Select-Object -First 40
  Get-WinEvent -FilterHashtable @{LogName='Application';ProviderName='Application Error';
    Id=1000;StartTime=$start} -ErrorAction SilentlyContinue |
    Where-Object {$_.Properties.Count -gt 0 -and $_.Properties[0].Value -match '^zerotier.*\.exe$'} |
    Select-Object -First 20
  Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-WLAN-AutoConfig/Operational';
    Id=8001,8003;StartTime=$start} -ErrorAction SilentlyContinue | Select-Object -First 20
)
@{events=@($events | Sort-Object TimeCreated | ForEach-Object {
  @{time=$_.TimeCreated.ToUniversalTime().ToString('o');source=$_.ProviderName;eventId=$_.Id}
})} | ConvertTo-Json -Compress -Depth 4
`;

async function windowsQuery(script) {
  if (process.platform!=='win32') return undefined;
  const executable = win32.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  try {
    const {stdout}=await exec(executable,['-NoProfile','-NonInteractive','-Command',script],
      {windowsHide:true,timeout:6000,maxBuffer:32768});
    return JSON.parse(stdout);
  } catch (_) {
    return {unavailable:true};
  }
}

function errorDetails(error) {
  const code = typeof error.code==='string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(error.code) ? error.code : 'UNKNOWN';
  return {code,httpStatus:Number.isInteger(error.statusCode) ? error.statusCode : undefined};
}

async function readConnection(api, room) {
  const reading = {time:new Date().toISOString(),roomId:room?.id,roomRole:room ? room.host ? 'host' : 'member' : undefined};
  try {
    const status = await api('GET','/status');
    reading.deviceId = status.address;
    reading.zeroTier = {version:status.version,online:status.online===true,...relayState(status),
      hasCustomRelay:Boolean(status.config?.settings?.tcpFallbackRelay)};
  } catch (error) {
    reading.apiError=errorDetails(error);
    return reading;
  }
  if (!room) return reading;
  const [networks, peers] = await Promise.allSettled([
    api('GET','/network'),
    room.host ? [] : api('GET','/peer')
  ]);
  if (networks.status==='fulfilled') {
    const network=networks.value.find(item=>(item.id || item.nwid)===room.id);
    reading.room = {status:network?.status || 'NOT_JOINED',assignedAddresses:network?.assignedAddresses || []};
  } else {
    reading.networkError=errorDetails(networks.reason);
  }
  if (!room.host && peers.status==='fulfilled') {
    const peer = peers.value.find(item=>item.address===room.id.slice(0,10));
    reading.hostPeer={known:Boolean(peer),activeDirectPaths:peer?.paths?.filter(item=>item.active).length || 0,
      latencyMs:Number.isFinite(peer?.latency) && peer.latency>=0 ? peer.latency : null};
  } else if (peers.status==='rejected') {
    reading.peerError=errorDetails(peers.reason);
  }
  return reading;
}

class ConnectionDiagnostics {
  constructor(api, getRoom, inspectWindows, getManagedPid=()=>undefined) {
    this.api=api;
    this.getRoom=getRoom;
    this.getManagedPid=getManagedPid;
    this.inspectWindows=inspectWindows || (pid=>windowsQuery(`$managedPid=${Number.isSafeInteger(pid) ? pid : '0'}
`+WINDOWS_SERVICE_QUERY));
    this.history=[];
  }
  start() {
    const tick=()=>void this.sample().catch(()=>{});
    tick();
    this.timer=setInterval(tick,INTERVAL_MS);
  }
  stop() {
    clearInterval(this.timer);
  }
  record(event) {
    const cutoff=Date.now()-HISTORY_MS;
    this.history=this.history.filter(item=>Date.parse(item.time)>=cutoff).slice(-(HISTORY_MS/INTERVAL_MS));
    this.history.push(event);
  }
  mark(action) {
    this.record({time:new Date().toISOString(),action});
  }
  sample() {
    if (!this.pending) this.pending=this.capture().finally(()=>{this.pending=undefined;});
    return this.pending;
  }
  async capture() {
    const reading=await readConnection(this.api,this.getRoom());
    this.record(reading);
    const pid=this.getManagedPid();
    const state=JSON.stringify([pid,reading.zeroTier,reading.apiError,reading.room?.status,reading.hostPeer?.known]);
    if (this.lastState!==state) {
      this.lastState=state;
      reading.windowsService=await this.inspectWindows(pid);
      reading.macService=await inspectMacRelay(reading.zeroTier);
    }
    return reading;
  }
  async report() {
    const [current, windowsEvents]=await Promise.all([this.sample(),windowsQuery(WINDOWS_EVENT_QUERY)]);
    if (process.platform==='darwin' && !current.macService) current.macService=await inspectMacRelay(current.zeroTier);
    return {current,history:this.history.toSorted((a,b)=>a.time.localeCompare(b.time)),windowsEvents};
  }
}

module.exports = {ConnectionDiagnostics};
