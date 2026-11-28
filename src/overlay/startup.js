const get=id=>document.getElementById(id);
function showError(e) {get('error').hidden=!e;get('error').textContent=e?.message.replace(/^Error invoking remote method .*?Error: /,'')||'';}
window.rooms.onInstallProgress(step=>{
  get('title').textContent=step.phase==='install'?'正在安装 EasyTier 2.6.4':'正在校验 EasyTier 2.6.4';
  get('detail').textContent=step.name;
  get('progress').max=step.total;get('progress').value=step.done;
});
async function prepare(){
  get('retry').hidden=true;showError(null);
  try{
    const name=await window.rooms.prepare();
    get('installPage').hidden=true;get('nicknamePage').hidden=false;
    get('nick').value=name;get('nick').focus();
  }catch(e){get('title').textContent='EasyTier 准备失败';showError(e);get('retry').hidden=false;}
}
get('retry').onclick=prepare;
get('nicknameForm').onsubmit=async event=>{
  event.preventDefault();const button=event.currentTarget.querySelector('button');button.disabled=true;showError(null);
  try{await window.rooms.confirmName(get('nick').value);}
  catch(e){showError(e);button.disabled=false;}
};
prepare();
