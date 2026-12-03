'use strict';
window.projectBackupsView = function(view) {
  const el=(tag,text='',props={})=>Object.assign(document.createElement(tag),props,{textContent:text});
  const button=(text,fn,kind='quiet')=>{const b=el('button',text,{type:'button',className:`btn ${kind}`});b.onclick=fn;return b;};
  const date=value=>value?new Date(value).toLocaleString():'Not yet';
  const size=value=>`${(value/1024**2).toFixed(1)} MB`;
  let stopped=false,pending=false,again=false,timer,busy=false,data,initialized=false,sourceSignature='',archiveSignature='';
  const selected=new Set(),boxes=new Map();
  const section=el('section','',{className:'pc-card project-backups'});section.append(el('h2','Automatic project backups'),el('p','Save selected code projects and the panel’s notes/settings to another local drive. Restoring always creates a separate copy.',{className:'sub'}));
  const message=el('p','Loading project backup settings...',{className:'pc-message'});message.setAttribute('role','status');
  const destination=el('input','',{type:'text',placeholder:'H:\\MasterControlPanelBackups',value:'H:\\MasterControlPanelBackups'});destination.setAttribute('aria-label','Project backup destination folder');
  const enabled=el('input','',{type:'checkbox'}),keep=el('select');keep.setAttribute('aria-label','Backup copies retained per project');for(const n of[3,7,14,30])keep.append(el('option',`${n} copies per project`,{value:String(n)}));keep.value='7';
  const enabledLabel=el('label','',{className:'check'});enabledLabel.append(enabled,'Back up daily while the panel is running');
  const destinationLabel=el('label','Backup folder');destinationLabel.append(destination);
  const sourceList=el('div','',{className:'project-backup-sources'});
  const settings=el('details','',{className:'pc-preferences'});settings.append(el('summary','Project backup settings'),destinationLabel,enabledLabel,keep,el('h3','Projects to back up'),sourceList);
  const save=button('Save backup settings',()=>act({action:'settings',enabled:enabled.checked,destination:destination.value.trim(),sourceIds:[...selected],keep:Number(keep.value)}),'primary');settings.append(save,el('p','Code backups exclude Git history, installed dependencies, caches and generated builds. Panel data includes only selected JSON settings/history files—not speech models, logs or running-process state.',{className:'hint'}));
  const status=el('p','',{className:'hint'}),actions=el('div','',{className:'row'});
  const now=button('Back up now',()=>act({action:'backup'}),'primary'),open=button('Open backup folder',()=>act({action:'open-destination'}));actions.append(now,open);
  const results=el('div'),archives=el('div'),restored=el('div');section.append(message,status,actions,settings,results,restored,archives);view.append(section);
  async function request(body){const r=await fetch('/api/pc/project-backups',body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Error(d.error||'Project backup request failed.');return d;}
  function controls(){const locked=busy||!data||data.busy;destination.disabled=enabled.disabled=keep.disabled=save.disabled=locked;for(const b of boxes.values())b.disabled=locked;now.disabled=locked||!data?.settings.destination||!data?.settings.sourceIds.length;open.disabled=busy||!data?.settings.destination;for(const b of archives.querySelectorAll('button'))b.disabled=locked;}
  async function act(body){if(stopped||busy)return;busy=true;controls();message.textContent='Working...';try{const r=await request(body);if(!stopped)message.textContent=r.message||'Operation started.';}catch(e){if(!stopped)message.textContent=e.message;}finally{busy=false;if(!stopped)refresh();}}
  function draw(d){data=d;if(!initialized){destination.value=d.settings.destination||'H:\\MasterControlPanelBackups';enabled.checked=d.settings.enabled;keep.value=String(d.settings.keep);d.settings.sourceIds.forEach(id=>selected.add(id));settings.open=!d.settings.destination;initialized=true;}
    const sources=JSON.stringify(d.sources);if(sources!==sourceSignature){sourceSignature=sources;boxes.clear();const rows=d.sources.map(item=>{const row=el('label','',{className:'check'}),box=el('input','',{type:'checkbox',checked:selected.has(item.id)});box.onchange=()=>{box.checked?selected.add(item.id):selected.delete(item.id);};boxes.set(item.id,box);const name=el('span',item.name);name.append(el('small',item.path,{className:'hint'}));row.append(box,name);return row;});sourceList.replaceChildren(...rows);if(!rows.length)sourceList.append(el('p','No registered Git checkouts are available.'));}
    status.textContent=`Last successful project backup: ${date(d.lastSuccessAt)}. ${d.settings.enabled?'Daily backups enabled.':'Daily backups disabled.'}`;
    if(d.job?.running)message.textContent=d.job.message;else if(d.job?.error)message.textContent=d.job.error;else if(d.lastError)message.textContent=d.lastError;else if(d.job?.message)message.textContent=d.job.message;else if(message.textContent==='Loading project backup settings...')message.textContent=d.settings.destination?'Project backup storage is configured.':'Choose projects and a backup folder, then save your settings.';
    results.replaceChildren(...(d.job?.results||[]).map(result=>el('p',`${result.ok?'Saved':'Failed'}: ${result.name}${result.message?` · ${result.message}`:''}`,{className:result.ok?'hint':'warn-text'})));
    restored.replaceChildren();if(d.job?.type==='restore'&&d.job.path&&!d.job.running)restored.append(el('p',`Restored copy: ${d.job.path}`),button('Open restored copy',()=>act({action:'open-restored'})));
    const signature=JSON.stringify(d.archives);if(signature!==archiveSignature){archiveSignature=signature;const content=[el('h3','Saved project copies')];if(!d.archives.length)content.push(el('p','No project backup archives yet.',{className:'hint'}));
      for(const item of d.archives.slice(0,50)){const row=el('div','',{className:'project-backup-archive'}),text=el('div');text.append(el('strong',item.name),el('p',`${date(item.at)} · ${size(item.bytes)} · ${item.files} files`,{className:'hint'}));row.append(text,button('Restore a copy',()=>{if(confirm(`Restore a separate copy of ${item.name} from ${date(item.at)}? Your original project will stay unchanged.`))act({action:'restore',id:item.id});}));content.push(row);}if(d.archives.length>50)content.push(el('p',`Showing the newest 50 of ${d.archives.length} saved copies.`,{className:'hint'}));archives.replaceChildren(...content);}
    controls();
  }
  async function refresh(){if(stopped)return;if(pending){again=true;return;}pending=true;clearTimeout(timer);try{const d=await request();if(!stopped)draw(d);}catch(e){if(!stopped)message.textContent=e.message;}finally{pending=false;if(!stopped){if(again){again=false;refresh();}else timer=setTimeout(refresh,data?.busy?2000:30000);}}}
  refresh();return()=>{stopped=true;clearTimeout(timer);};
};
