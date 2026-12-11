export function panelPage(origin:string,account:number,nonce:string){
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Support Copilot</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style nonce="${nonce}">:root{color-scheme:light dark}body{font:15px system-ui;margin:0;padding:1rem;max-width:46rem}h1{font-size:1.18rem;margin:0}p{margin:.45rem 0 .8rem}label{display:block;margin:.75rem 0}textarea{display:block;width:100%;box-sizing:border-box;margin-top:.3rem;font:inherit;padding:.5rem;resize:vertical}input,button{font:inherit;padding:.4rem}button{margin:.2rem .25rem .2rem 0}#status{min-height:1.4em}[hidden]{display:none!important}</style>
<h1>Support Copilot</h1><p id="conversation">Waiting for Chatwoot conversation…</p>
<div id="signin"><label>Chatwoot profile API token <input id="token" type="password" autocomplete="off"></label>
<button id="connect" disabled>Connect</button><small>Use your own token from Chatwoot Profile Settings. It is kept in this browser tab for this session.</small></div>
<div id="controls" hidden><button id="forget">Forget token</button><button id="reload">Load latest draft</button>
<form id="generate"><label>One-off instruction (optional)<textarea id="instruction" maxlength="1000" rows="2" placeholder="Keep it short and ask for the exact error."></textarea></label>
<label><input id="replace" type="checkbox" checked> Replace the previous Copilot draft</label>
<button id="draft">Generate / regenerate</button></form>
<label>Reply text (edit here before copying)<textarea id="reply" rows="5" placeholder="The latest draft will appear here."></textarea></label>
<button id="copy">Copy reply</button><small>Paste it into Chatwoot’s Reply box when ready. Nothing is sent automatically.</small></div>
<p id="status" role="status" aria-live="polite"></p>
<script nonce="${nonce}">
const parentOrigin=${JSON.stringify(origin)}, account=${account};
const el=id=>document.getElementById(id), storageKey='support-copilot.agent.'+account;
let current=null, token='', generation=0;
try{token=sessionStorage.getItem(storageKey)||''}catch{}
function controls(on){el('signin').hidden=on;el('controls').hidden=!on}
function status(text){el('status').textContent=text}
function forget(){token='';generation++;try{sessionStorage.removeItem(storageKey)}catch{}controls(false);el('reply').value='';el('instruction').value='';el('token').value=''}
async function api(ticket,method='GET',data,auth=token){
  const r=await fetch('/api/panel/tickets/'+ticket+'/draft',{method,headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined});
  const j=await r.json();
  if(!r.ok){const e=new Error(j.error||'Copilot request failed');e.status=r.status;throw e}
  return j;
}
async function refresh(auth=token){
  if(!current||!auth)return;
  const ticket=current, seq=++generation;
  status('Loading draft…');
  try{
    const j=await api(ticket,'GET',undefined,auth);
    if(seq!==generation)return;
    token=auth;try{sessionStorage.setItem(storageKey,auth)}catch{}
    controls(true);el('token').value='';el('reply').value=j.reply||'';
    status(j.reply?'Draft loaded.':'No Copilot draft for the latest customer message yet.');
  }catch(e){if(seq!==generation)return;if(e.status===403)controls(false);status(e.message)}
}
el('connect').onclick=()=>refresh(el('token').value.trim());
el('forget').onclick=()=>{forget();status('Token cleared.')};
el('reload').onclick=()=>refresh();
el('generate').onsubmit=async e=>{
  e.preventDefault();if(!current||!token)return;
  const ticket=current, seq=++generation, button=el('draft');
  button.disabled=true;status('Generating a private draft…');
  try{
    const j=await api(ticket,'POST',{instruction:el('instruction').value,replacePrevious:el('replace').checked});
    if(seq!==generation)return;
    el('reply').value=j.reply||'';el('instruction').value='';
    status('Private draft posted.'+(j.notRemoved?' The previous draft could not be removed.':'')+(j.cited?'':' No supporting source was cited.'));
  }catch(e){if(seq===generation)status(e.message)}finally{button.disabled=false}
};
el('copy').onclick=async()=>{
  const reply=el('reply');if(!reply.value)return;
  try{await navigator.clipboard.writeText(reply.value);status('Reply copied.')}
  catch{reply.focus();reply.select();status('Reply selected. Press Ctrl+C or Command+C to copy.')}
};
window.addEventListener('message',event=>{
  if(!parentOrigin||event.origin!==parentOrigin||event.source!==window.parent)return;
  let message;
  try{message=typeof event.data==='string'?JSON.parse(event.data):event.data}catch{return}
  if(message?.event!=='appContext')return;
  const conversation=message.data?.conversation;
  const next=Number(conversation?.id), received=Number(conversation?.account_id);
  if(received!==account||!Number.isSafeInteger(next)||next<1){
    current=null;generation++;controls(false);el('connect').disabled=true;el('reply').value='';el('instruction').value='';status('This conversation is outside the configured account.');return;
  }
  if(next===current)return;
  current=next;generation++;controls(false);el('reply').value='';el('instruction').value='';
  el('conversation').textContent='Conversation #'+next;el('connect').disabled=false;
  if(token)refresh();else status('');
});
if(window.parent===window||!parentOrigin)status('Open the Support Copilot tab inside a Chatwoot conversation.');
else window.parent.postMessage('chatwoot-dashboard-app:fetch-info',parentOrigin);
</script></html>`;
}