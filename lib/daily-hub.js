'use strict';
const fs = require('node:fs/promises'); const path = require('node:path'); const crypto = require('node:crypto'); const win = require('./winproc');
const fail = (status, message) => Object.assign(new Error(message), {status});
const clean = (value,max,label) => { if(typeof value!=='string'||!value.trim()||value.trim().length>max)throw fail(400,`${label} must contain 1 to ${max} characters.`);return value.trim(); };
// Repeating tasks: completing one adds the next occurrence, moved forward until it is in the future.
const REPEATS = { daily: 'every day', weekly: 'every week', monthly: 'every month' };
function nextDue(dueAt, repeat, now) {
 const d=new Date(dueAt);
 do{if(repeat==='daily')d.setDate(d.getDate()+1);else if(repeat==='weekly')d.setDate(d.getDate()+7);else{const day=d.getDate();d.setDate(1);d.setMonth(d.getMonth()+1);d.setDate(Math.min(day,new Date(d.getFullYear(),d.getMonth()+1,0).getDate()));}}while(d.getTime()<=now);
 return d.getTime();
}
// Notes archive: the notes as they were at the end of each day, kept for a year.
const ARCHIVE_DAYS = 365;
const localDay = t => { const d=new Date(t);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
class DailyHub {
 constructor({dataDir,notify}={}) {
  this.file=path.join(dataDir,'daily-hub.json');this.state={tasks:[],notes:'',bookmarks:[],focus:null,activity:[],updatedAt:null};this.notify=notify||(()=>this.toast());
  this.ready=fs.readFile(this.file,'utf8').then(text=>{this.state={...this.state,...JSON.parse(text)};}).catch(e=>{if(e.code!=='ENOENT')throw e;});this.queue=Promise.resolve();
 }
 async mutate(change) {
  const job=this.queue.catch(()=>{}).then(async()=>{await this.ready;const draft=structuredClone(this.state);const result=change(draft);draft.updatedAt=Date.now();await fs.mkdir(path.dirname(this.file),{recursive:true});const temp=this.file+'.tmp';await fs.writeFile(temp,JSON.stringify(draft,null,2));await fs.rename(temp,this.file);this.state=draft;return result;});this.queue=job;return job;
 }
 record(d,text) {d.activity.unshift({id:crypto.randomUUID(),at:Date.now(),text});d.activity=d.activity.slice(0,100);}
 async view() {await this.ready;await this.queue.catch(()=>{});const {notesArchive=[],...rest}=this.state;return {...rest,repeats:REPEATS,archive:notesArchive.map(n=>({date:n.date,savedAt:n.savedAt,length:n.text.length,preview:n.text.replace(/\s+/g,' ').trim().slice(0,140)})),now:Date.now()};}
 // Notes archive: one day's text, or the days whose notes contain q.
 async archive({date,q}={}) {
  await this.ready;const list=this.state.notesArchive||[];
  if(date!==undefined){if(!/^\d{4}-\d{2}-\d{2}$/.test(String(date)))throw fail(400,'Choose a day.');const hit=list.find(n=>n.date===date);if(!hit)throw fail(404,'No notes were saved that day.');return hit;}
  const text=String(q??'').trim().toLowerCase();if(text.length<2||text.length>200)throw fail(400,'Type 2 to 200 characters to search your notes.');
  return {q:text,results:list.filter(n=>n.text.toLowerCase().includes(text)).map(n=>{const i=n.text.toLowerCase().indexOf(text);return{date:n.date,snippet:(i>60?'…':'')+n.text.slice(Math.max(0,i-60),i+text.length+80).replace(/\s+/g,' ')+(i+text.length+80<n.text.length?'…':'')};})};
 }
 start(){this.timer=setInterval(()=>this.tick().catch(()=>{}),15000);this.timer.unref();this.tick().catch(()=>{});}
 stop(){clearInterval(this.timer);}
 async toast(){return win.powershell(`$ErrorActionPreference='Stop'; [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null; [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] > $null; $xml=New-Object Windows.Data.Xml.Dom.XmlDocument; $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>Master Control Panel</text><text>Your focus timer or task reminder is ready. Open Daily Hub to review.</text></binding></visual></toast>'); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Microsoft.Windows.PowerShell').Show([Windows.UI.Notifications.ToastNotification]::new($xml));`,{timeout:10000});}
 async tick(){
  if(this.ticking)return this.ticking;
  this.ticking=(async()=>{await this.ready;const now=Date.now();if(!(this.state.focus?.status==='running'&&this.state.focus.endsAt<=now)&&!this.state.tasks.some(t=>!t.done&&t.dueAt&&t.dueAt<=now&&!t.notifiedAt))return;
   const changed=await this.mutate(d=>{let count=0;if(d.focus?.status==='running'&&d.focus.endsAt<=Date.now()){d.focus.status='finished';d.focus.finishedAt=Date.now();this.record(d,'Focus session finished.');count++;}for(const task of d.tasks)if(!task.done&&task.dueAt&&task.dueAt<=Date.now()&&!task.notifiedAt){task.notifiedAt=Date.now();count++;}return count;});
   if(changed)try{await this.notify();}catch{}
  })().finally(()=>{this.ticking=null;});return this.ticking;
 }
 async act(body){
  if(!body||typeof body!=='object')throw fail(400,'Invalid daily action.');
  return this.mutate(d=>{
   const task=()=>{const t=d.tasks.find(t=>t.id===body.id);if(!t)throw fail(404,'Task not found.');return t;};
   if(body.action==='task-add'){
    if(d.tasks.length>=300)throw fail(409,'Keep up to 300 tasks. Remove old completed tasks to add more.');const text=clean(body.text,300,'Task');
    const dueAt=body.dueAt??null;if(dueAt!==null&&(!Number.isFinite(dueAt)||dueAt<0||dueAt>4102444800000))throw fail(400,'Choose a valid reminder time.');
    const repeat=body.repeat??null;if(repeat!==null&&!REPEATS[repeat])throw fail(400,'Choose daily, weekly or monthly.');if(repeat&&dueAt===null)throw fail(400,'A repeating task needs a reminder time.');
    d.tasks.unshift({id:crypto.randomUUID(),text,dueAt,repeat,done:false,createdAt:Date.now(),completedAt:null,notifiedAt:null});this.record(d,'Added task: '+text+(repeat?` (${REPEATS[repeat]})`:''));return{message:repeat?`Repeating task added: ${REPEATS[repeat]}.`:'Task added.'};
   }
   if(body.action==='task-toggle'){
    if(typeof body.done!=='boolean')throw fail(400,'Choose a task state.');const t=task();t.done=body.done;t.completedAt=t.done?Date.now():null;if(!t.done)t.notifiedAt=null;this.record(d,(t.done?'Completed: ':'Reopened: ')+t.text);
    if(t.done&&t.repeat&&REPEATS[t.repeat]&&!t.nextId){const next={id:crypto.randomUUID(),text:t.text,dueAt:nextDue(t.dueAt??Date.now(),t.repeat,Date.now()),repeat:t.repeat,done:false,createdAt:Date.now(),completedAt:null,notifiedAt:null};t.nextId=next.id;if(d.tasks.length<300)d.tasks.unshift(next);return{message:`Task completed. Next one: ${new Date(next.dueAt).toLocaleString()}.`};}
    return{message:t.done?'Task completed.':'Task reopened.'};
   }
   if(body.action==='task-snooze'){const t=task();if(![3600000,86400000,604800000].includes(body.duration))throw fail(400,'Choose one hour, one day or one week.');t.dueAt=Date.now()+body.duration;t.notifiedAt=null;return{message:'Reminder rescheduled.'};}
   if(body.action==='task-remove'){const t=task();d.tasks=d.tasks.filter(v=>v.id!==t.id);this.record(d,'Removed task: '+t.text);return{message:'Task removed.'};}
   if(body.action==='notes-save'){
    if(typeof body.text!=='string'||body.text.length>20000)throw fail(400,'Notes can contain up to 20,000 characters.');d.notes=body.text;
    // The last save of each day is that day's archived copy (empty notes are not archived).
    const today=localDay(Date.now()),cutoff=localDay(Date.now()-ARCHIVE_DAYS*86400000);d.notesArchive=(d.notesArchive||[]).filter(n=>n.date!==today&&n.date>=cutoff);
    if(body.text.trim())d.notesArchive.unshift({date:today,savedAt:Date.now(),text:body.text});
    return{message:'Notes saved on this PC.'};
   }
   if(body.action==='bookmark-add'){
    if(d.bookmarks.length>=50)throw fail(409,'Keep up to 50 useful links.');const name=clean(body.name,80,'Link name');let url;try{url=new URL(body.url);}catch{throw fail(400,'Enter a complete http or https address.');}if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.href.length>2048)throw fail(400,'Use an http or https link without embedded credentials.');
    d.bookmarks.push({id:crypto.randomUUID(),name,url:url.href});this.record(d,'Saved link: '+name);return{message:'Link added.'};
   }
   if(body.action==='bookmark-remove'){const item=d.bookmarks.find(v=>v.id===body.id);if(!item)throw fail(404,'Link not found.');d.bookmarks=d.bookmarks.filter(v=>v.id!==body.id);return{message:'Link removed.'};}
   if(body.action==='focus-start'){if(![15,25,45,60,90].includes(body.minutes))throw fail(400,'Choose a supported focus duration.');if(d.focus?.status==='running')throw fail(409,'A focus session is already running.');d.focus={id:crypto.randomUUID(),minutes:body.minutes,startedAt:Date.now(),endsAt:Date.now()+body.minutes*60000,status:'running'};this.record(d,`Started ${body.minutes}-minute focus session.`);return{message:'Focus timer started. You can leave this page; the panel keeps time.'};}
   if(body.action==='focus-stop'){if(d.focus?.status==='running'){d.focus.status='cancelled';this.record(d,'Focus session stopped.');}return{message:'Focus timer stopped.'};}
   throw fail(400,'Unknown daily action.');
  });
 }
}
module.exports={DailyHub};
