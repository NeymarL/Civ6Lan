function Set-RelayMode([bool]$enabled) {
  $file = Join-Path $directory 'local.conf'
  $existed = Test-Path -LiteralPath $file
  $config = [PSCustomObject]@{}
  if ($existed) {
    $info = Get-Item -LiteralPath $file -Force
    if ($info.PSIsContainer -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "config" }
    $config = [IO.File]::ReadAllText($file) | ConvertFrom-Json
  }
  if ($config -isnot [PSCustomObject]) { throw "config" }
  if (!$config.PSObject.Properties['settings']) {
    $config | Add-Member -MemberType NoteProperty -Name settings -Value ([PSCustomObject]@{})
  }
  $settings = $config.settings
  if ($settings -isnot [PSCustomObject]) { throw "config" }
  if ($enabled -and $settings.PSObject.Properties['allowTcpFallbackRelay'] -and !$settings.allowTcpFallbackRelay) { throw "relay-disabled" }
  if (($settings.forceTcpRelay -eq $true) -eq $enabled) { return }
  $settings | Add-Member -MemberType NoteProperty -Name forceTcpRelay -Value $enabled -Force
  function Write-Config([byte[]]$content) {
    $temp = Join-Path $directory ('.civ6-relay-' + [Guid]::NewGuid().ToString('N'))
    $stream = [IO.File]::Open($temp, [IO.FileMode]::CreateNew)
    try {
      try { $stream.Write($content, 0, $content.Length) } finally { $stream.Dispose() }
      if ([IO.File]::Exists($file)) { [IO.File]::Replace($temp, $file, [NullString]::Value) }
      else { [IO.File]::Move($temp, $file) }
    } finally { [IO.File]::Delete($temp) }
  }
  Write-Config ([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $config -Depth 100)))
}

# Invoked through the Windows UAC prompt. The loopback port and both random
# handshake values are supplied by the Electron main process.
$ErrorActionPreference = 'Stop'
$client = New-Object Net.Sockets.TcpClient
$restore = $false
$node = $null
$binary = $null
$gate = $null
$hasGate = $false
$stage = 'handshake'
function Force-KillProcessId([int]$processId) {
  if ($processId -le 0) { return }
  $taskkill = Join-Path ([Environment]::SystemDirectory) 'taskkill.exe'
  try {
    $killProc = Start-Process -FilePath $taskkill -ArgumentList '/F','/PID',"$processId" -WindowStyle Hidden -PassThru -ErrorAction Stop
    try {
      if (!$killProc.WaitForExit(5000)) { try { $killProc.Kill() } catch {} }
    } finally { $killProc.Dispose() }
  } catch {
    Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
  }
}

function Get-ZeroTierProcessIds([string]$exePath) {
  try {
    return @(Get-CimInstance Win32_Process -Filter "Name='zerotier-one_x64.exe'" -ErrorAction Stop |
      Where-Object { $_.ExecutablePath -eq $exePath } |
      ForEach-Object { [int]$_.ProcessId })
  } catch {
    return @(Get-Process -Name 'zerotier-one_x64' -ErrorAction SilentlyContinue |
      Where-Object { try { $_.Path -eq $exePath } catch { $false } } |
      ForEach-Object { [int]$_.Id })
  }
}

function Stop-ZeroTierProcesses([string]$exePath, [int]$graceMs = 0, [int]$timeoutMs = 5000) {
  if ($graceMs -gt 0) {
    $graceDeadline = [DateTime]::UtcNow.AddMilliseconds($graceMs)
    while ([DateTime]::UtcNow -lt $graceDeadline) {
      if (@(Get-ZeroTierProcessIds $exePath).Count -eq 0) { return $true }
      Start-Sleep -Milliseconds 200
    }
  }
  $remaining = @(Get-ZeroTierProcessIds $exePath)
  if ($remaining.Count -eq 0) { return $true }
  foreach ($procId in $remaining) { Force-KillProcessId $procId }
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (@(Get-ZeroTierProcessIds $exePath).Count -eq 0) { return $true }
    Start-Sleep -Milliseconds 200
  }
  return (@(Get-ZeroTierProcessIds $exePath).Count -eq 0)
}

function Wait-ServiceStopped($svc, [int]$timeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    $svc.Refresh()
    if ($svc.Status -eq 'Stopped') { return $true }
    Start-Sleep -Milliseconds 200
  }
  $svc.Refresh()
  return ($svc.Status -eq 'Stopped')
}

function Stop-OwnedNode {
  if ($node -and !$node.HasExited) {
    # The child has its own hidden console. Let ZeroTier flush controller state.
    [void][Civ6Console]::FreeConsole()
    if ([Civ6Console]::AttachConsole($node.Id)) {
      [void][Civ6Console]::SetConsoleCtrlHandler([IntPtr]::Zero,$true)
      [void][Civ6Console]::GenerateConsoleCtrlEvent(0,0)
      [void]$node.WaitForExit(4000)
      [void][Civ6Console]::FreeConsole()
    }
    if (!$node.HasExited) {
      try { $node.Kill() } catch { Force-KillProcessId $node.Id }
      [void]$node.WaitForExit(5000)
    }
  }
}
try {
  $client.Connect('127.0.0.1',$controlPort)
  $stream = $client.GetStream()
  $reader = New-Object IO.StreamReader($stream)
  $writer = New-Object IO.StreamWriter($stream)
  $writer.AutoFlush = $true
  $writer.WriteLine($hello)
  $stream.ReadTimeout = 5000
  if ($reader.ReadLine() -cne $ack) { throw 'handshake' }
  $stream.ReadTimeout = -1
  $stage = 'binary'
  $common = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)
  $parent = Join-Path $common 'ZeroTier'
  $directory = Join-Path $parent 'One'
  $exe = Join-Path $directory 'zerotier-one_x64.exe'
  foreach ($path in @($parent,$directory,$exe)) {
    if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'path' }
  }
  $binary = [IO.File]::Open($exe,'Open','Read','Read')
  if ((Get-FileHash -InputStream $binary -Algorithm SHA256).Hash -ne '42f70baa0746586b293c3b6f8980cfb1ebebbf06a064cbb6238c79318af283ec') { throw 'hash' }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Civ6Console {
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint signal,uint group);
  [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler,bool add);
}
'@
  $stage = 'handover'
  $gate = New-Object Threading.Mutex($false,'Global\Civ6LanZeroTierForeground')
  try { $hasGate = $gate.WaitOne(15000) }
  catch [Threading.AbandonedMutexException] { $hasGate = $true }
  if (!$hasGate) { throw 'in-use' }
  $service = Get-Service -Name ZeroTierOneService
  if ($service.Status -in @('Running','StartPending','ContinuePending')) { $restore = $true }
  if ($service.Status -ne 'Stopped') {
    $sc = Join-Path ([Environment]::SystemDirectory) 'sc.exe'
    $stopCmd = $null
    try {
      if ($service.Status -eq 'StartPending') {
        $startDeadline = [DateTime]::UtcNow.AddSeconds(5)
        while ([DateTime]::UtcNow -lt $startDeadline -and $service.Status -eq 'StartPending') {
          Start-Sleep -Milliseconds 200
          $service.Refresh()
        }
      }
      if ($service.Status -notin @('Stopped','StopPending')) {
        $stopCmd = Start-Process -FilePath $sc -ArgumentList 'stop','ZeroTierOneService' -WindowStyle Hidden -PassThru
      }
      if (!(Wait-ServiceStopped $service 5000)) {
        $cim = Get-CimInstance Win32_Service -Filter "Name='ZeroTierOneService'" -ErrorAction SilentlyContinue
        if ($cim -and $cim.ProcessId -gt 0) {
          Force-KillProcessId ([int]$cim.ProcessId)
        }
        [void](Stop-ZeroTierProcesses $exe 0 5000)
        if (!(Wait-ServiceStopped $service 10000)) { throw 'service' }
      }
    } finally {
      if ($stopCmd) {
        if (!$stopCmd.HasExited) {
          [void]$stopCmd.WaitForExit(2000)
          if (!$stopCmd.HasExited) { try { $stopCmd.Kill() } catch {} }
        }
        $stopCmd.Dispose()
      }
    }
  }
  if (!(Stop-ZeroTierProcesses $exe 1500 5000)) { throw 'in-use' }
  while ($true) {
    $stage = 'launch'
    $node = Start-Process -FilePath $exe -ArgumentList '-C' -WorkingDirectory $directory -WindowStyle Hidden -PassThru
    $stage = 'api'
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      if ($node.HasExited) { throw 'exited' }
      $port = 0
      $portFile = Join-Path $directory 'zerotier-one.port'
      if ([IO.File]::Exists($portFile)) {
        [void][int]::TryParse([IO.File]::ReadAllText($portFile).Trim(),[ref]$port)
      }
      if ($port -gt 0 -and $port -le 65535 -and (Get-NetTCPConnection -State Listen -OwningProcess $node.Id -LocalPort $port -ErrorAction SilentlyContinue)) { break }
      if ([DateTime]::UtcNow -ge $deadline) { throw 'timeout' }
      Start-Sleep -Milliseconds 350
    } while ($true)
    $secretFile = Get-Item -LiteralPath (Join-Path $directory 'authtoken.secret') -Force
    if ($secretFile.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'path' }
    $key = [IO.File]::ReadAllText($secretFile.FullName).Trim()
    if ($key -cnotmatch '^[A-Za-z0-9]{16,128}$') { throw 'token' }
    $writer.WriteLine("READY $($node.Id) $port $key")
    $stage = 'running'
    do {
      $line = $reader.ReadLineAsync()
      while (!$line.Wait(500)) { if ($node.HasExited) { throw 'exited' } }
      $command = $line.Result
      if ($null -eq $command -or $command -eq 'restart') { break }
      if ($command -notin @('force','standard')) { throw 'command' }
      try { Set-RelayMode ($command -eq 'force'); break }
      catch {
        $reason = if ($_.Exception.Message -eq 'relay-disabled') { 'relay-disabled' } else { 'config' }
        $writer.WriteLine("ERROR $reason")
      }
    } while ($true)
    if ($null -eq $command) { break }
    Stop-OwnedNode
    $node.Dispose()
    $node = $null
  }
} catch {
  $reason = "FAILED $stage"
  if ($node -and $node.HasExited) { $reason += " $($node.ExitCode)" }
  if ($writer) { try { $writer.WriteLine($reason) } catch {} }
} finally {
  try { Stop-OwnedNode }
  finally {
    if ($binary) { $binary.Dispose() }
    try {
      if ($restore) {
        $svc = Get-Service -Name ZeroTierOneService -ErrorAction SilentlyContinue
        if ($svc -and $svc.Status -eq 'Stopped') { Start-Service -InputObject $svc -ErrorAction SilentlyContinue }
      }
    } catch {}
    finally {
      if ($hasGate) { $gate.ReleaseMutex() }
      if ($gate) { $gate.Dispose() }
      $client.Close()
    }
  }
}
