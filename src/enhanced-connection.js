const {serviceDirectory} = require('./service-config');
const {restartService} = require('./restart-service');

const ADMIN_PERL = `on run argv
  set cmd to "/usr/bin/perl -e"
  repeat with value in argv
    set cmd to cmd & " " & quoted form of (contents of value)
  end repeat
  do shell script cmd with administrator privileges
end run`;

function relayState(status) {
  return {
    forced:status.config?.settings?.forceTcpRelay === true,
    active:status.tcpFallbackActive === true
  };
}

function isServiceReachable(status) {
  const {forced,active}=relayState(status);
  return active || (!forced && status.online===true);
}

// Only the fixed ZeroTier service directory and restart command are used.
// Room data and credentials never enter the privileged scripts.
const macConfigScript = String.raw`
use strict;
use warnings;
use File::Temp qw(tempfile);
use JSON::PP qw(decode_json encode_json);
my ($dir, $enabled) = @ARGV;
my @dirStat = lstat($dir);
die "Unsafe ZeroTier directory" unless -d _ && $dirStat[4] == 0 && !($dirStat[2] & 0022);
my $path = "$dir/local.conf";
my $before;
if (lstat($path)) {
  die "Unsafe ZeroTier configuration" unless -f _;
  open(my $input, '<:raw', $path) or die "Cannot read ZeroTier configuration";
  $before = do { local $/; <$input> } // '';
}
my $config = defined($before) ? decode_json($before) : {};
die "Invalid ZeroTier configuration" unless ref($config) eq 'HASH';
$config->{settings} = {} unless exists $config->{settings};
my $settings = $config->{settings};
die "Invalid ZeroTier settings" unless ref($settings) eq 'HASH';
if ($enabled && exists($settings->{allowTcpFallbackRelay}) &&
    !$settings->{allowTcpFallbackRelay}) { exit 2; }
exit 0 if !!$settings->{forceTcpRelay} == !!$enabled;
$settings->{forceTcpRelay} = $enabled ? JSON::PP::true : JSON::PP::false;
sub write_config {
  my ($content) = @_;
  my ($output, $temp) = tempfile('.civ6-relay-XXXXXX', DIR => $dir, UNLINK => 1);
  binmode($output, ':raw');
  print {$output} $content or die "Cannot write ZeroTier configuration";
  close($output) or die "Cannot close ZeroTier configuration";
  rename($temp, $path) or die "Cannot replace ZeroTier configuration";
}
write_config(encode_json($config));
sub restart { system('/bin/launchctl', 'kickstart', '-k', 'system/com.zerotier.one') == 0 }
unless (restart()) {
  if (defined($before)) { write_config($before); }
  else { unlink($path) or die "Cannot restore ZeroTier configuration"; }
  restart();
  exit 1;
}
`;

function relayCommand(enabled, platform = process.platform) {
  if (typeof enabled !== 'boolean') throw new Error('连接模式无效。');
  if (platform === 'darwin') {
    return {
      file:'/usr/bin/osascript',
      args:['-e', ADMIN_PERL, '--', macConfigScript, serviceDirectory('darwin'), enabled ? '1' : '0']
    };
  }
  throw new Error('当前系统不支持增强连接。');
}

async function changeRelay(enabled, readStatus) {
  const status = await restartService(readStatus, {
    command:relayCommand(enabled),
    change:enabled ? '开启增强连接' : '恢复标准连接',
    ready:status=>relayState(status).forced===enabled
  });
  const state = relayState(status);
  if (state.forced !== enabled) throw new Error('ZeroTier 尚未应用新的连接模式，请重试。');
  return state;
}

module.exports = {changeRelay, relayState, isServiceReachable, relayCommand};
