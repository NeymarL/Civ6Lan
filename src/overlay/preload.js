const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('rooms',{onInstallProgress:listener=>{ipcRenderer.on('overlay-install-progress',(_event,step)=>listener(step));},...Object.fromEntries(
  ['prepare','confirmName','state','create','join','reconnect','leave','measure','mode','copy','steam','diagnostics'].map(action=>
    [action,(...args)=>ipcRenderer.invoke('civ6-overlay',action,...args)]))});
