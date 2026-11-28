const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const {execFile} = require('node:child_process');
const {elevatedWindowsCommand} = require('./restart-service');

const messages = {
  binary:'无法校验已安装的 ZeroTier 1.12.2 x64 程序。',
  handover:'无法接管 ZeroTier。请确认系统服务可停止，且没有其他应用运行该节点。',
  launch:'Windows 未能启动 ZeroTier 进程。',
  api:'ZeroTier 进程未能就绪，无法确认本机 API 端口和令牌。',
  running:'Windows 上的 ZeroTier 进程已退出。请点击重启或重新打开 App。',
  config:'无法更新 ZeroTier 的 local.conf。',
  'relay-disabled':'本机 local.conf 已禁用 TCP 中继。'
};

async function launch(port, hello, ack, onExit) {
  const source = await fs.readFile(path.join(__dirname,'windows-node.ps1'),'utf8');
  const command = elevatedWindowsCommand(`$controlPort=${port}\n$hello='${hello}'\n$ack='${ack}'\n`+source);
  execFile(command.file,command.args,{windowsHide:true},error=>onExit(error?.code));
}

class WindowsNode {
  constructor(onEvent=()=>{}, run=launch) {
    this.onEvent=onEvent;
    this.run=run;
  }

  async start() {
    if (this.closing) await this.closing;
    if (this.session) return this.session.ready.promise;
    const session={ready:Promise.withResolvers(),done:Promise.withResolvers(),server:net.createServer()};
    this.session=session;
    this.required=true;
    this.failure=undefined;
    const hello=crypto.randomBytes(32).toString('hex'), ack=crypto.randomBytes(32).toString('hex');
    session.pending=session.ready;
    session.timer=setTimeout(()=>this.fail(session,'等待 Windows 管理员授权或节点启动超时。'),120000);
    session.server.on('error',()=>this.fail(session,'无法打开 Windows 节点控制连接。'));
    session.server.on('connection',socket=>{
      let buffer='';
      socket.setTimeout(3000,()=>socket.destroy());
      socket.on('error',()=>socket.destroy());
      socket.on('close',()=>{
        if (session.socket===socket && !session.stopping) this.fail(session,messages.running);
      });
      socket.on('data',chunk=>{
        buffer+=chunk.toString('ascii');
        if (buffer.length>512) return socket.destroy();
        let newline;
        while ((newline=buffer.indexOf('\n'))>=0) {
          const line=buffer.slice(0,newline).replace(/\r$/,'');
          buffer=buffer.slice(newline+1);
          if (session.stopping || this.session!==session) return socket.destroy();
          if (!session.socket) {
            if (line!==hello) return socket.destroy();
            session.socket=socket;
            socket.setTimeout(0);
            session.server.close();
            socket.write(ack+'\n');
          } else if (socket!==session.socket) {
            return socket.destroy();
          } else {
            this.message(session,line);
          }
        }
      });
    });
    session.server.listen(0,'127.0.0.1',()=>{
      if (session.stopping) return;
      session.launched=true;
      const exited=code=>{
        session.done.resolve();
        if (!session.stopping) this.fail(session,code===1223?'已取消 Windows 管理员授权。':messages.running);
      };
      Promise.resolve().then(()=>this.run(session.server.address().port,hello,ack,exited)).catch(()=>exited(1));
    });
    return session.ready.promise;
  }

  message(session,line) {
    const ready=/^READY ([1-9]\d{0,9}) ([1-9]\d{0,4}) ([A-Za-z0-9]{16,128})$/.exec(line);
    if (ready && +ready[2]<=65535 && session.pending) {
      this.endpoint={pid:+ready[1],port:+ready[2],token:ready[3]};
      this.onEvent('windows-node-started-'+ready[1]);
      session.pending.resolve();
    } else if (/^ERROR (config|relay-disabled)$/.test(line) && session.previous && session.pending) {
      this.endpoint=session.previous;
      session.pending.reject(new Error(messages[line.slice(6)]));
    } else {
      const failure=/^FAILED (binary|handover|launch|api|running)(?: (-?\d{1,10}))?$/.exec(line);
      const message=messages[failure?.[1]] || 'Windows 节点控制连接异常。';
      this.fail(session,message+(failure?.[2] ? ' 进程退出码 '+failure[2]+'。' : ''));
      return;
    }
    session.previous=undefined;
    session.pending=undefined;
    clearTimeout(session.timer);
  }

  async restart(mode='restart') {
    if (!['restart','force','standard'].includes(mode)) throw new Error('连接模式无效。');
    const running=Boolean(this.endpoint);
    await this.start();
    if (!running && mode==='restart') return;
    const session=this.session;
    if (!session || !this.endpoint || session.pending) throw new Error('节点正在重启，请稍候。');
    session.previous=this.endpoint;
    this.endpoint=undefined;
    const pending=session.pending=Promise.withResolvers();
    session.timer=setTimeout(()=>this.fail(session,'等待 ZeroTier 进程重启超时。'),60000);
    session.socket.write(mode+'\n');
    return pending.promise;
  }

  fail(session,message) {
    if (session.stopping) return;
    this.failure=new Error(message);
    this.onEvent(message);
    void this.stop();
  }

  stop() {
    const session=this.session;
    if (!session) return this.closing || Promise.resolve();
    session.stopping=true;
    this.session=undefined;
    this.endpoint=undefined;
    clearTimeout(session.timer);
    session.pending?.reject(this.failure || new Error('Windows 节点已关闭。'));
    session.server.close();
    session.socket?.destroy();
    // A late UAC acceptance cannot pass the handshake after closing the listener.
    this.closing=(session.socket && session.launched ? session.done.promise : Promise.resolve())
      .finally(()=>{this.closing=undefined;});
    return this.closing;
  }
}

module.exports={WindowsNode};
