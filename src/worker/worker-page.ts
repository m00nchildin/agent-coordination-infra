export const workerPage = `<!doctype html>
<html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Worker · 本机共享</title>
<style>
*{box-sizing:border-box}body{background:#f3f6fa;color:#172b44;font:15px/1.6 system-ui;margin:5vh auto;padding:0 18px;max-width:880px}
header,footer,.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}header,footer{justify-content:space-between}
section,dialog{background:white;border:1px solid #dce4ed;border-radius:18px;padding:22px;margin:18px auto}
h1,h2,p{margin:0 0 10px}h2{font-size:18px}small,p{color:#546881}small{letter-spacing:2px}
input,button{font:inherit;padding:8px 12px;border:1px solid #cad6e4;border-radius:9px;background:white;color:inherit;min-width:0}
button{cursor:pointer;color:#1560ba}button:hover{background:#eff6ff}button:disabled{opacity:.5}
#save{background:#155ace;color:white;padding:10px 24px}article{border-top:1px solid #ddd;padding:16px 0}
input[type=text]{width:100%;margin:4px 0 10px}.grow{flex:1;min-width:170px}
#status,.ok{color:#00745e}.bad,#note{color:#a03f18}div,span{overflow-wrap:anywhere}
dialog{width:min(540px,95vw);margin:auto}dialog::backdrop{background:#172b4466}#folders{max-height:45vh;overflow:auto;margin:12px 0}
#folders button{display:block;width:100%;text-align:left;border:none}footer{position:sticky;bottom:0;background:#f3f6fa;padding:14px 0}
</style>
<header><div><small>WORKER / 0.5</small><h1>本机共享</h1></div><div id="status"></div></header>
<section><h2>只读目录</h2><p>根目录选项目文件夹，子目录填 src 等相对路径。多个路径用逗号分隔，点号表示整个项目。</p>
<div id="repos"></div><button id="add">＋ 添加仓库</button></section>
<section><h2>Agent 共享</h2><p id="mode"></p><div class="row" id="agents"></div></section>
<footer><span id="note" role="status"></span><button id="save">保存并重新连接</button></footer>
<dialog id="picker"><h2>选择本机文件夹</h2><div id="here"></div><div id="folders"></div>
<div class="row"><button id="cancel">取消</button><button id="choose">使用此目录</button></div></dialog>
<script>
const el=id=>document.getElementById(id);
const note=t=>el('note').textContent=t;
async function api(url,body){
 const res=await fetch(url,{method:body?'POST':'GET',headers:{'x-worker-console':'1',...(body?{'content-type':'application/json'}:{})},body:JSON.stringify(body)});
 const data=await res.json();
 if(!res.ok)throw Error(data.message);
 return data;
}
function button(parent,title,action){
 const b=document.createElement('button'); b.textContent=title;b.onclick=action;parent.append(b);
}
async function browse(input,folder){
 try{
 const d=await api('/browse',{folder});
 el('here').textContent=d.here;const list=el('folders');list.replaceChildren();
 button(list,'↑ 上一级',()=>browse(input,d.parent));
 for(const path of d.children)button(list,path.slice(d.here.length),()=>browse(input,path));
 el('choose').onclick=()=>{input.value=d.here;input.dispatchEvent(new Event('input',{bubbles:true}));el('picker').close()};
 el('picker').showModal();
 }catch(e){el('picker').close();note(e.message)}
}
el('cancel').onclick=()=>el('picker').close();
function row(repo,checks=[]){
 const box=document.createElement('article');
 box.innerHTML='<div class="row"><label class="grow">仓库 ID<input type=text placeholder="mac-demo"></label><label class="grow">授权子目录<input type=text placeholder="src"></label><button>移除</button></div><div class="row"><label class="grow">本机根目录<input type=text placeholder="绝对路径"></label><button>浏览…</button></div><div></div>';
 const [id,sub,root]=box.querySelectorAll('input');
 id.value=repo.repoId;root.value=repo.rootDir;sub.value=repo.allowedSubdirs.join(',');
 const [remove,pick]=box.querySelectorAll('button');
 remove.onclick=()=>box.remove();pick.onclick=()=>browse(root,'');
 for(const check of checks){
 const line=document.createElement('div');line.className=check.ok?'ok':'bad';line.textContent=check.message+' · '+check.dir;box.lastChild.append(line);
 }
 box.oninput=()=>box.lastChild.replaceChildren();
 box.read=()=>({...repo,repoId:id.value.trim(),rootDir:root.value,allowedSubdirs:sub.value.split(',').map(s=>s.trim())});
 el('repos').append(box);
}
el('add').onclick=()=>row({repoId:'',rootDir:'',allowedSubdirs:['src']});
async function load(refresh){
 const d=await api('/state');
 el('status').textContent=d.nodeId+' · '+(d.online?'已连接':'连接中')+(d.busy?' · 执行中':'');
 if(!refresh)return;
 el('repos').replaceChildren();d.repos.forEach((r,i)=>row(r,d.checks[i]));
 if(!d.repos.length)row({repoId:'',rootDir:'',allowedSubdirs:['src']});
 el('mode').textContent=d.mode==='full'?'仅向可信控制面开放。Agent 可以运行命令，权限不限于上方只读目录。':'当前为仅工具模式。启用 Agent 需用完整模式重新配对。';
 el('agents').replaceChildren();
 for(const a of d.detected){
 const label=document.createElement('label'),input=document.createElement('input');
 input.type='checkbox';input.value=a.name;input.checked=d.agents.includes(a.name);
 input.disabled=!a.installed||d.mode!=='full';label.append(input,a.name+(a.installed?'':' · 未检测到'));el('agents').append(label);
 }
}
el('save').onclick=async()=>{
 el('save').disabled=true;
 try{
 const repos=Array.from(el('repos').children,b=>b.read()).filter(r=>r.repoId||r.rootDir);
 const agents=Array.from(document.querySelectorAll('#agents input:checked:not(:disabled)'),a=>a.value);
 if(repos.some(r=>r.allowedSubdirs.includes('.'))&&!confirm('确认共享整个项目目录？'))return;
 await api('/save',{repos,agents});await load(true);note('配置已保存，请查看顶部连接状态');
 }catch(e){note(e.message)}finally{el('save').disabled=false}
};
load(true).catch(e=>note(e.message));setInterval(()=>load(false).catch(()=>el('status').textContent='Worker 不可达'),5000);
</script></html>`;
