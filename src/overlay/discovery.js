const fs = require('node:fs/promises');

async function readDiscovery(session, previous) {
  const base = {instance:session.instance, startedAtMs:session.startedAtMs};
  try {
    const data = JSON.parse((await fs.readFile(session.snapshotPath,'utf8')).replace(/^\uFEFF/,''));
    if (!Array.isArray(data.events)) throw new Error(data.error || '采集器未就绪');
    return {...base,...data};
  } catch (e) {
    const saved = previous?.instance === session.instance ? previous : base;
    return {...saved,readError:e.code || e.message};
  }
}

function discoveryReport(sample, now=Date.now()) {
  const {events=[],total=0,...status} = sample || {};
  const stages = {};
  for (const event of events) stages[event.stage]=(stages[event.stage] || 0)+1;
  let coverage = 'observing';
  if (!status.updatedAtMs) coverage = 'unavailable';
  else if (status.readError || now-status.updatedAtMs>5000) coverage = 'stale';
  else if (!status.roomInterfaces || !status.lanInterfaces || status.error || status.errors?.length) coverage = 'partial';
  return {schema:1,coverage,...status,total,overwritten:Math.max(0,total-events.length),stages,events,
    guide:'atMs 为 UTC Unix 毫秒。lan-tx 为本机物理网卡上的广播，relay-submit/error 为 Mac 提交转发的结果，room-tx/rx 为房间网卡的出站/入站观察。两端按相近时间、fingerprint、端口和长度对照，重复内容可能有相同指纹。记录限最近 256 条，仅覆盖 IPv4 UDP 找房端口 62900–62999。网卡收包无法证明游戏已处理。'};
}
module.exports={readDiscovery,discoveryReport};
