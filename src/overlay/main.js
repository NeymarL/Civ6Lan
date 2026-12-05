const {app,BrowserWindow,ipcMain,dialog,clipboard,shell}=require('electron');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const {pathToFileURL}=require('node:url');
const {createRoom,joinRoom,invite,subnet,collision}=require('./room');
const {launch,readState,readDiagnostics,digest}=require('./launcher');
const {Controller}=require('./controller');
const {nickname}=require('../room-profiles');
const page=path.join(__dirname,'room.html');
const startup=path.join(__dirname,'startup.html');
const {installTools}=require('./install');
const releases=require('./releases.json');
let win,controller,timer,quitting=false;
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(async()=>{
  const file=path.join(app.getPath('userData'),'easytier-room-v1.json');
  const bundle=app.isPackaged?path.join(process.resourcesPath,'overlay-tools'):
    path.join(app.getAppPath(),'dist','overlay-tools',process.platform+'-'+process.arch);
  const platform=process.platform+'-'+process.arch;
  const source=path.join(app.getPath('userData'),'overlay-tools','2.6.4',platform);
  let prepared=false,confirmed=false,macHash;
  controller=new Controller({policy:new (require('./policy').RoomPolicy)(),interfaces:os.networkInterfaces,readState,save:async data=>{
    await fs.writeFile(file+'.tmp',JSON.stringify(data),{mode:0o600});await fs.rename(file+'.tmp',file);
  },launch:async(room,name)=>{
    return launch(source,room,name,macHash);
  }});
  try{
    const model=JSON.parse(await fs.readFile(file,'utf8'));
    const name=nickname(model.name);
    if(model.room) {
      const room=joinRoom(invite(model.room));
      Object.assign(room,{privateKey:model.room.privateKey,personal:model.room.personal===true,revision:Number.isSafeInteger(model.room.revision)?model.room.revision:-1});
      controller.model={name,room};controller.reset('房间已保存，点击重新连接');
    }else controller.model={name,room:null};
  }catch(e){if(e.code!=='ENOENT')controller.reset('无法读取上次的房间，可重新创建或加入');}
  if(!controller.model.name){
    try{controller.model.name=nickname(JSON.parse(await fs.readFile(path.join(app.getPath('userData'),'room.json'),'utf8')).nickname);}catch{}
  }
  const setup={
    prepare:async()=>{
      const release=releases[platform];
      if(!release)throw new Error('当前系统没有对应的 EasyTier 组件');
      const files={...release.files};
      if(process.platform==='darwin'){
        macHash=app.isPackaged?require('../../package.json').discoveryHash:digest(await fs.readFile(path.join(bundle,'mac-discovery')));
        files['mac-discovery']=macHash;
      }
      await installTools(bundle,source,files,step=>{
        if(!win.isDestroyed())win.webContents.send('overlay-install-progress',step);
      });
      prepared=true;
      return controller.model.name;
    },
    confirmName:async(value)=>{
      if(!prepared)throw new Error('请先完成 EasyTier 安装');
      const name=nickname(value);
      if(!name)throw new Error('请输入联机昵称');
      await controller.persist({...controller.model,name});
      confirmed=true;
      win.setResizable(true);win.setMaximizable(true);win.setMinimumSize(570,540);win.setSize(920,760);win.center();
      await win.loadFile(page);
    }
  };
  const operations={
    create:async(title)=>controller.enter(createRoom(title),controller.model.name),
    join:async(code)=>{
      const room=joinRoom(code);
      if(collision(subnet(room.secret),os.networkInterfaces()))throw new Error('房间网段与本机网卡重叠，请房主新建房间');
      await controller.enter(room,controller.model.name);
    },
    reconnect:async()=>{if(controller.model.room)await controller.connect();},
    leave:()=>controller.leave(),
    measure:()=>controller.measure(),
    mode:(scope,value)=>controller.mode(scope,value),
    copy:()=>{
      const code=controller.invitation;
      if(!code)throw new Error('请先进入房间');
      clipboard.writeText(code);
    },
    steam:()=>shell.openExternal('steam://rungameid/289070'),
    diagnostics:async()=>{
      const [coreDiagnostics,discovery]=await Promise.all([readDiagnostics(controller.session),controller.exportDiscovery()]);
      const result=await dialog.showSaveDialog(win,{defaultPath:'civ6-room-diagnostics.json',filters:[{name:'JSON',extensions:['json']}]});
      if(!result.canceled) await fs.writeFile(result.filePath,JSON.stringify({time:new Date().toISOString(),platform:process.platform,appVersion:app.getVersion(),core:'2.6.4',state:controller.snapshot(),coreDiagnostics,discovery,history:controller.history},null,2));
    }
  };
  let busy=false;
  ipcMain.handle('civ6-overlay',async(event,action,...args)=>{
    if(event.sender!==win?.webContents || event.senderFrame!==win.webContents.mainFrame) throw new Error('无效的窗口请求');
    if(event.senderFrame.url===pathToFileURL(startup).href && Object.hasOwn(setup,action)){
      if(busy||quitting)throw new Error('请等待当前操作完成');
      busy=true;
      try{return await setup[action](...args);}finally{busy=false;}
    }
    if(!confirmed || event.senderFrame.url!==pathToFileURL(page).href)throw new Error('请先确认联机昵称');
    if(action==='state')return controller.viewState();
    if(!Object.hasOwn(operations,action)||busy||quitting)throw new Error('请等待当前操作完成');
    busy=true;
    try{await controller.serialize(()=>operations[action](...args));return controller.viewState();}
    finally{busy=false;}
  });
  win=new BrowserWindow({width:480,height:460,resizable:false,maximizable:false,backgroundColor:'#0d1624',
    webPreferences:{preload:path.join(__dirname,'preload.js'),sandbox:true,nodeIntegration:false,contextIsolation:true}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',e=>e.preventDefault());
  await win.loadFile(startup);
  if(process.argv.includes('--smoke-test')){
    if(!app.commandLine.hasSwitch('user-data-dir'))throw new Error('冒烟测试需指定独立的 --user-data-dir');
    await win.webContents.executeJavaScript(`new Promise((resolve,reject)=>{
      const end=Date.now()+10000;const check=()=>{if(!document.querySelector('#nicknamePage').hidden)return resolve();
      if(Date.now()>end)return reject(Error(document.querySelector('#error').textContent||'未进入昵称页'));setTimeout(check,50);};check();})`);
    if(win.isResizable())throw new Error('启动页未使用小窗');
    const loaded=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));
    await win.webContents.executeJavaScript("document.querySelector('#nick').value='启动测试';document.querySelector('#nicknameForm').requestSubmit()");
    await loaded;
    const visible=await win.webContents.executeJavaScript("window.rooms.state().then(s=>({screen:s.room?'room':'lobby',phase:s.phase,loaded:!!document.getElementById('create')}))");
    if(visible.screen==='room'){
      const displayed=await win.webContents.executeJavaScript("document.getElementById('roomInvite').textContent");
      if(!controller.invitation || displayed!==controller.invitation)throw new Error('房间邀请码显示错误');
    }
    if(!visible.loaded)throw new Error('房间窗口加载失败');
    console.log(JSON.stringify(visible));app.quit();return;
  }
  let polling=false;
  timer=setInterval(async()=>{
    if(polling||busy||quitting)return;
    polling=true;
    try{await controller.serialize(()=>controller.tick());}catch{controller.note('网络状态刷新失败');}finally{polling=false;}
  },2000);
}).catch(e=>{console.error(e.message);app.exit(1);});
app.on('second-instance',()=>{win?.restore();win?.focus();});
app.on('window-all-closed',()=>app.quit());
app.on('before-quit',e=>{
  if(!controller||quitting)return;
  e.preventDefault();quitting=true;clearInterval(timer);
  controller.serialize(()=>controller.stop()).finally(()=>app.quit());
});
