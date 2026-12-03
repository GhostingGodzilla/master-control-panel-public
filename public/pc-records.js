'use strict';
(() => {
 const el=(tag,text='',props={})=>Object.assign(document.createElement(tag),props,{textContent:text});
 const button=(text,fn,cls='quiet')=>{const b=el('button',text,{type:'button',className:'btn '+cls});b.onclick=fn;return b;};
 const request=async(route,body)=>{const r=await fetch(route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw Error(d.error||'Request failed.');return d;};
 window.pcRecordsView=function(view,{section='notifications'}={}){
  const history=section==='history';let stopped=false,timer,busy=false,data,previous='';
  const head=el('div','',{className:'page-head'}),title=el('div');title.append(el('p','MY COMPUTER',{className:'eyebrow'}),el('h1',history?'Update history':'Notifications'),el('p',history?'Saved update results, including failed or interrupted batches.':'Review alerts, mark them as read, or snooze them until later.',{className:'sub'}));head.append(title);
  const message=el('p','Loading...',{className:'pc-message'});message.setAttribute('role','status');
  const filter=el('select');filter.setAttribute('aria-label',history?'Filter update history':'Filter notifications');
  for(const [value,label]of(history?[['all','All batches'],['failed','Needs attention'],['completed','Completed']]:[['active','Active alerts'],['all','All alerts'],['snoozed','Snoozed'],['read','Read']]))filter.append(el('option',label,{value}));
  const refresh=button('Refresh',load),bar=el('div','',{className:'row records-toolbar'});bar.append(filter,refresh);const list=el('div','',{className:'records-list'});view.append(head,bar,message,list);
  filter.onchange=()=>draw(true);
  async function act(body){if(busy||stopped)return;busy=true;refresh.disabled=true;message.textContent='Saving...';try{const r=await request('/api/pc/action',body);if(!stopped){message.textContent=r.message||'Saved.';await load();window.PanelPCBadge?.refresh();}}catch(e){if(!stopped)message.textContent=e.message;}finally{busy=false;refresh.disabled=false;}}
  function alertRow(a){const row=el('article','',{className:'pc-card record-alert'});row.append(el('span',a.status,{className:'badge '+(a.status==='active'?'warn':'')}),el('h2',a.text));
   const actions=el('div','',{className:'row'});
   if(a.status!=='read')actions.append(button('Mark read',()=>act({action:'alert-acknowledge',id:a.id})));
   if(a.status==='snoozed')row.append(el('p','Snoozed until '+new Date(a.snoozedUntil).toLocaleString(),{className:'hint'}));
   if(a.status!=='active')actions.append(button('Show again',()=>act({action:'alert-restore',id:a.id})));
   const duration=el('select');duration.setAttribute('aria-label','Snooze duration for '+a.text);for(const [value,text]of[[3600000,'1 hour'],[86400000,'1 day'],[604800000,'1 week']])duration.append(el('option',text,{value:String(value)}));
   actions.append(duration,button('Snooze',()=>act({action:'alert-snooze',id:a.id,duration:Number(duration.value)})));row.append(actions);return row;
  }
  function batchRow(batch){const row=el('article','',{className:'pc-card record-batch'}),head=el('div','',{className:'section-head'});head.append(el('h2',new Date(batch.startedAt).toLocaleString()),el('span',batch.status,{className:'badge '+(['failed','interrupted'].includes(batch.status)?'warn':'on')}));row.append(head,el('p',`${batch.items.length} apps · ${(batch.results||[]).filter(r=>r.ok).length} completed`,{className:'hint'}));
   const details=el('details');details.append(el('summary','Apps and installer results'));const results=new Map((batch.results||[]).map(r=>[r.id,r])),ul=el('ul','',{className:'history-results'});
   for(const item of batch.items){const result=results.get(item.id),li=el('li');li.append(el('strong',item.name),el('span',result?(result.ok?'Completed':'Failed'):batch.status==='interrupted'?'Interrupted':'Pending',{className:'badge '+(result?.ok?'on':'')}),el('p',`${item.installed||'?'} → ${item.available||'?'}`,{className:'hint'}));if(result?.message)li.append(el('p',result.message));if(result?.output){const output=el('details');output.append(el('summary','Installer output'),el('pre',result.output));li.append(output);}ul.append(li);}details.append(ul);row.append(details);
   if(batch.retryableIds?.length){const retry=button('Retry failed ('+batch.retryableIds.length+')',()=>{const selected=batch.items.filter(i=>batch.retryableIds.includes(i.id));if(confirm('Retry these available failed updates?\n\n'+selected.map(i=>i.name).join('\n')+'\n\nInstallers run one at a time.'))act({action:'retry-failed',batchId:batch.id});},'primary');retry.disabled=!!data.install?.running;row.append(retry);}
   else if(['failed','interrupted'].includes(batch.status))row.append(el('p',data.catalogFresh?'No failed apps from this batch are currently listed as available updates.':'Run a fresh update check before retrying failed apps.',{className:'hint'}));return row;
  }
  function draw(force=false){if(!data)return;const signature=JSON.stringify([data,filter.value]);if(!force&&signature===previous)return;previous=signature;
   const items=history?(data.batches||[]).filter(b=>filter.value==='all'||(filter.value==='failed'?['failed','interrupted'].includes(b.status):b.status===filter.value)):(data.allAlerts||[]).filter(a=>filter.value==='all'||a.status===filter.value);
   list.replaceChildren(...(items.length?items.map(history?batchRow:alertRow):[el('p',history?'No matching update batches yet. Future updates will be saved here.':'No matching notifications.',{className:'empty'})]));
  }
  async function load(){clearTimeout(timer);try{const d=await request(history?'/api/pc/history':'/api/pc/notifications');if(stopped)return;data=d;draw();if(message.textContent==='Loading...')message.textContent=history?'History stays on this PC.':'New update versions create new alerts, even after older alerts are marked read.';}catch(e){if(!stopped)message.textContent=e.message;}finally{if(!stopped)timer=setTimeout(load,data?.install?.running?2000:15000);}}
  load();return()=>{stopped=true;clearTimeout(timer);};
 };
})();
