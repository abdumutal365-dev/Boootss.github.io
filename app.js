const $ = id => document.getElementById(id);
let token = sessionStorage.getItem('afk-token') || '';
let socket = null;
let logLines = [];

async function api(url, method = 'GET', body) {
  const res = await fetch(url, {
    method, headers: { 'Content-Type': 'application/json', 'x-dashboard-token': token },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
function showApp() {
  $('login').hidden = true; $('app').hidden = false;
  if (socket) socket.disconnect();
  socket = io({ auth: { token } });
  socket.on('connect', () => {});
  socket.on('connect_error', () => addLog({time:new Date().toISOString(),message:'Потеряна связь с панелью',level:'warn'}));
  socket.on('initial', data => {
    renderState(data.status);
    logLines = data.logs || [];
    renderLogs();
  });
  socket.on('state', renderState);
  socket.on('log', entry => { logLines.push(entry); if(logLines.length>250)logLines.shift(); renderLogs(); });
  socket.on('logs-cleared', () => { logLines=[]; renderLogs(); });
  api('/api/status').then(renderState).catch(e => addLog({time:new Date().toISOString(),message:e.message,level:'error'}));
  api('/api/logs').then(items => {logLines=items;renderLogs();}).catch(()=>{});
}
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault(); $('loginError').textContent='';
  try {
    const data = await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('password').value})}).then(async r=>{const d=await r.json();if(!r.ok)throw Error(d.error);return d;});
    token=data.token; sessionStorage.setItem('afk-token',token); showApp();
  } catch(err) {$('loginError').textContent=err.message;}
});
function addLog(entry){logLines.push(entry);renderLogs();}
function renderLogs(){
  const root=$('logs');root.innerHTML='';
  if(!logLines.length){root.innerHTML='<div class="empty">Событий пока нет</div>';return;}
  for(const item of logLines.slice(-250)){
    const row=document.createElement('div');row.className='log '+(item.level||'');
    const time=document.createElement('time');time.textContent=new Date(item.time).toLocaleTimeString();
    const msg=document.createElement('span');msg.textContent=item.message;
    row.append(time,msg);root.append(row);
  }
  root.scrollTop=root.scrollHeight;
}
function renderState(s){
  const labels={offline:['Отключён','Бот не подключён'],connecting:['Подключается','Устанавливается соединение'],online:['Онлайн','Бот находится на сервере'],reconnecting:['Переподключение','Соединение восстанавливается']};
  const [title,sub]=labels[s.state]||labels.offline;
  $('stateText').textContent=title;$('stateSub').textContent=sub;
  $('statusDot').className='status-dot '+(s.state==='online'?'online':s.state==='offline'?'':'');
  $('uptime').textContent=formatTime(s.uptimeSeconds||0);
  $('retries').textContent=s.reconnectAttempts||0;
  $('lastError').textContent=s.lastDisconnect||'Нет';
  if(s.host)$('host').value=s.host;
  if(s.port)$('port').value=s.port;
  if(s.username)$('username').value=s.username;
}
function formatTime(n){return [Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(x=>String(x).padStart(2,'0')).join(':');}
$('connectForm').addEventListener('submit',async e=>{
  e.preventDefault();$('connectBtn').disabled=true;
  try{
    await api('/api/connect','POST',{host:$('host').value,port:$('port').value,username:$('username').value,auth:$('auth').value});
  }catch(err){addLog({time:new Date().toISOString(),message:err.message,level:'error'});}
  finally{$('connectBtn').disabled=false;}
});
$('disconnectBtn').addEventListener('click',async()=>{
  try{await api('/api/disconnect','POST');}catch(err){addLog({time:new Date().toISOString(),message:err.message,level:'error'});}
});
$('clearLogs').addEventListener('click',async()=>{try{await api('/api/clear-logs','POST');}catch(e){addLog({time:new Date().toISOString(),message:e.message,level:'error'});}});
$('copyLogs').addEventListener('click',async()=>{
  try{await navigator.clipboard.writeText(logLines.map(x=>`${x.time} [${x.level}] ${x.message}`).join('\n'));$('copyLogs').textContent='Скопировано';setTimeout(()=>$('copyLogs').textContent='Копировать',1500);}catch(e){addLog({time:new Date().toISOString(),message:'Не удалось скопировать журнал',level:'warn'});}
});
if(token) showApp();
