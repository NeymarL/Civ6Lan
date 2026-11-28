const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('rooms',Object.fromEntries(
  ['state','create','join','reconnect','leave','mode','copy','steam','diagnostics'].map(action=>
    [action,(...args)=>ipcRenderer.invoke('civ6-overlay',action,...args)])));
