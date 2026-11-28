const {probeRoomPeer}=require('../room-probe');

// Measure the virtual peer, including all hops when the path uses a relay.
class LinkQuality {
  constructor(probe=probeRoomPeer){this.probe=probe;this.clear();}
  clear(){this.generation=(this.generation||0)+1;this.entries=new Map();}
  update(local,peers,now=Date.now(),force=false){
    const active=new Set(peers.filter(p=>!p.self).map(p=>p.ip));
    for(const ip of this.entries.keys())if(!active.has(ip))this.entries.delete(ip);
    const tasks=[];
    for(const peer of peers){
      if(peer.self || !local)continue;
      let entry=this.entries.get(peer.ip);
      if(!entry){entry={samples:[],last:0};this.entries.set(peer.ip,entry);}
      if(entry.result)peer.quality=entry.result;
      if(entry.pending){if(force && entry.task)tasks.push(entry.task);continue;}
      if(!force && now-entry.last<30000)continue;
      entry.pending=true;entry.last=now;
      const generation=this.generation;
      const task=Promise.resolve(this.probe(local,peer.ip)).then(measurement=>{
        if(generation!==this.generation || !measurement)return;
        entry.samples.push(measurement);if(entry.samples.length>10)entry.samples.shift();
        const times=entry.samples.flatMap(s=>s.times||[]);
        const ordered=[...times].sort((a,b)=>a-b);
        const delta=times.slice(1).map((v,i)=>Math.abs(v-times[i]));
        const sent=entry.samples.reduce((n,s)=>n+s.sent,0);
        const received=entry.samples.reduce((n,s)=>n+s.replies,0);
        entry.result={rtt:measurement.latency,p95:ordered[Math.ceil(.95*ordered.length)-1]??null,
          jitter:delta.length?delta.reduce((a,b)=>a+b,0)/delta.length:null,loss:sent?100*(sent-received)/sent:null,
          sent,received,measuredAt:Date.now()};
        peer.quality=entry.result;
      }).catch(()=>{}).finally(()=>{entry.pending=false;entry.task=null;});
      entry.task=task;
      tasks.push(task);
    }
    return Promise.all(tasks);
  }
}
module.exports={LinkQuality};
