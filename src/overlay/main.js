const {app,BrowserWindow,ipcMain,dialog,clipboard,shell}=require('electron');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const {pathToFileURL}=require('node:url');
const {createRoom,joinRoom,invite,subnet,collision}=require('./room');
const {launch,readState,digest}=require('./launcher');
const {Controller}=require('./controller');
const {nickname}=require('../room-profiles');
const page=path.join(__dirname,'room.html');
let win,controller,timer,quitting=false;
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(async()=>{
  const file=path.join(app.getPath('userData'),'easytier-room-v1.json');
  const source=app.isPackaged?path.join(process.resourcesPath,'overlay-tools'):
    path.join(app.getAppPath(),'dist','overlay-tools',process.platform+'-'+process.arch);
  controller=new Controller({policy:new (require('./policy').RoomPolicy)(),interfaces:os.networkInterfaces,readState,save:async data=>{
    await fs.writeFile(file+'.tmp',JSON.stringify(data),{mode:0o600});await fs.rename(file+'.tmp',file);
  },launch:async(room,name)=>{
    const macHash=process.platform==='darwin'?(app.isPackaged?require('../../package.json').discoveryHash:digest(await fs.readFile(path.join(source,'mac-discovery')))):null;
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
  const operations={
    create:async(name,title)=>controller.enter(createRoom(title),nickname(name)||'玩家'),
    join:async(name,code)=>{
      const room=joinRoom(code);
      if(collision(subnet(room.secret),os.networkInterfaces()))throw new Error('房间网段与本机网卡重叠，请房主新建房间');
      await controller.enter(room,nickname(name)||'玩家');
    },
    reconnect:async()=>{if(controller.model.room)await controller.connect();},
    leave:()=>controller.leave(),
    mode:(scope,value)=>controller.mode(scope,value),
    copy:()=>{if(controller.model.room)clipboard.writeText(invite(controller.model.room));},
    steam:()=>shell.openExternal('steam://rungameid/289070'),
    diagnostics:async()=>{
      const result=await dialog.showSaveDialog(win,{defaultPath:'civ6-room-diagnostics.json',filters:[{name:'JSON',extensions:['json']}]});
      if(!result.canceled) await fs.writeFile(result.filePath,JSON.stringify({platform:process.platform,core:'2.6.4',state:controller.snapshot(),history:controller.history},null,2));
    }
  };
  let busy=false;
  ipcMain.handle('civ6-overlay',async(event,action,...args)=>{
    if(event.sender!==win?.webContents || event.senderFrame!==win.webContents.mainFrame || event.senderFrame.url!==pathToFileURL(page).href) throw new Error('无效的窗口请求');
    if(action==='state')return controller.snapshot();
    if(!Object.hasOwn(operations,action)||busy||quitting)throw new Error('请等待当前操作完成');
    busy=true;
    try{await controller.serialize(()=>operations[action](...args));return controller.snapshot();}
    finally{busy=false;}
  });
  win=new BrowserWindow({width:920,height:760,minWidth:570,minHeight:540,backgroundColor:'#0d1624',
    webPreferences:{preload:path.join(__dirname,'preload.js'),sandbox:true,nodeIntegration:false,contextIsolation:true}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',e=>e.preventDefault());
  await win.loadFile(page);
  if(process.argv.includes('--smoke-test')){
    const visible=await win.webContents.executeJavaScript("window.rooms.state().then(s=>({screen:s.room?'room':'lobby',phase:s.phase,loaded:!!document.getElementById('create')}))");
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
