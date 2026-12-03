'use strict';
const { test } = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs/promises'); const path = require('node:path');
const { PCMonitor, parseUpgrades, newer } = require('../lib/pc-monitor');
test('WinGet parsing retains spaced names and versions and rejects unrecognized output', () => {
 const text='Name                 Id                Version       Available\n----------------------------------------------------------------\nExample App          Vendor.App        < 1.0         2.0\n1 upgrades available.';
 assert.deepEqual(parseUpgrades(text),[{name:'Example App',id:'Vendor.App',installed:'< 1.0',available:'2.0'}]);
 assert.deepEqual(parseUpgrades('No available upgrade found.'),[]);assert.throws(()=>parseUpgrades('network failure'));
 assert.equal(newer('621.01','617.42'),true);assert.equal(newer('617.42','621.01'),false);
});
async function fixture(t) {
 const dataDir=await fs.mkdtemp(path.join(__dirname,'../.test-tmp/pc-')); t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
 const calls=[]; const pc=new PCMonitor({dataDir,run:async(file,args)=>{calls.push({file,args});return {code:0,stdout:'done',stderr:''};},powershell:async()=>({code:0})});
 await pc.ready;return {pc,calls,dataDir};
}
test('program installs require a recent catalog entry, pass literal arguments, and never use all',async t=>{
 const {pc,calls}=await fixture(t);
 await assert.rejects(pc.act({action:'update-app',id:'Vendor.App'}),{status:400});
 pc.state.checks.apps={at:Date.now(),items:[{name:'App',id:'Vendor.App',installed:'1',available:'2'}]};pc.check=()=>{};
 await pc.act({action:'update-app',id:'Vendor.App'});await pc.installPromise;
 assert(calls[0].args.includes('--exact'));assert(calls[0].args.includes('Vendor.App'));assert(!calls[0].args.includes('--all'));
 pc.state.checks.apps.at=0;await assert.rejects(pc.act({action:'update-app',id:'Vendor.App'}),{status:409});
 await assert.rejects(pc.act({action:'open',target:'https://attacker.example'}),{status:400});
});
test('failed checks stay unavailable and notification IDs suppress repeated alerts',async t=>{
 const {pc}=await fixture(t);pc.health=async()=>({disks:[],gpu:null});pc.script=async()=>{throw Error('offline');};pc.run=async()=>({code:1,stdout:'',stderr:'offline'});let notifications=0;pc.notify=async()=>{notifications++;};
 pc.check();await pc.checkPromise;assert.equal(pc.state.checks.windows.error,'offline');assert(pc.state.alerts.some(a=>a.kind==='error'));assert.equal(notifications,1);
 pc.check();await pc.checkPromise;assert.equal(notifications,1);
 await pc.act({action:'backup-confirm'});assert(pc.state.personalBackup);assert(!pc.state.alerts.some(a=>a.id==='personal-backup'));
 await pc.act({action:'settings',daily:false,desktop:false});assert.equal(pc.state.settings.daily,false);
});
test('health alerts notify only on new thresholds and clear when readings recover', async t => {
 const {pc}=await fixture(t);let notifications=0;pc.notify=async()=>{notifications++;};
 pc.health=async()=>({disks:[{drive:'C:',total:100,free:5}],gpu:{temperature:90}});
 await pc.monitorHealth();assert.equal(notifications,1);assert.equal(pc.state.alerts.length,2);
 await pc.monitorHealth();assert.equal(notifications,1);
 pc.health=async()=>({disks:[{drive:'C:',total:100,free:50}],gpu:{temperature:50}});
 await pc.monitorHealth();assert.equal(pc.state.alerts.length,0);
});

test('older preferences keep newly introduced defaults and checks report an active installer', async t => {
 const {pc,dataDir}=await fixture(t);
 await fs.writeFile(path.join(dataDir,'pc-monitor.json'),JSON.stringify({settings:{daily:false},personalBackup:123}));
 const restored=new PCMonitor({dataDir});await restored.ready;
 assert.deepEqual(restored.state.settings,{daily:false,desktop:true,startup:false});
 assert.equal(restored.state.personalBackup,123);
 pc.job={running:false,message:'Checks complete.'};pc.install={running:true};
 assert.match(pc.check().message,/installer/);
});

test('selected updates run only chosen apps in order, hold the batch lock, and refresh once', async t => {
 const {pc}=await fixture(t);
 const catalog=Array.from({length:6},(_,i)=>({id:`Vendor.App${i+1}`,name:`App ${i+1}`,installed:'1',available:'2'}));
 pc.state.checks.apps={at:Date.now(),items:catalog};
 const wanted=['Vendor.App5','Vendor.App2','Vendor.App4','Vendor.App1','Vendor.App6'];
 const calls=[];let active=0,maxActive=0,finishCurrent,checks=0;
 pc.check=()=>{assert.equal(pc.install.running,false);checks++;};
 pc.run=async(file,args)=>{assert.equal(file,'winget.exe');assert(!args.includes('--all'));assert(args.includes('--exact'));active++;maxActive=Math.max(maxActive,active);calls.push(args[args.indexOf('--id')+1]);await new Promise(resolve=>{finishCurrent=resolve;});active--;return{code:0,stdout:'updated',stderr:''};};
 const started=await pc.act({action:'update-apps',ids:wanted});
 assert.match(started.message,/5 selected/);assert.equal(pc.install.total,5);assert.deepEqual(pc.install.queue.map(i=>i.id),wanted);
 for(let i=0;i<wanted.length;i++){
  for(let wait=0;calls.length<=i && wait<1000;wait++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(calls.length,i+1);
  assert.equal(pc.install.running,true);assert.equal(pc.install.completed,i);assert.equal(pc.install.currentId,wanted[i]);
  await assert.rejects(pc.act({action:'update-apps',ids:['Vendor.App3']}),{status:409});
  assert.match(PCMonitor.prototype.check.call(pc).message,/installer/);
  finishCurrent();await new Promise(setImmediate);
 }
 await pc.installPromise;
 assert.deepEqual(calls,wanted);assert.equal(maxActive,1);assert.equal(pc.install.completed,5);assert.equal(pc.install.running,false);assert.equal(pc.install.failed,false);assert.equal(pc.install.current,null);
 assert.deepEqual(pc.install.results.map(r=>r.id),wanted);assert(pc.install.results.every(r=>r.ok));assert.equal(checks,1);
});

test('batch validation rejects the entire selection before any installer starts', async t => {
 const {pc,calls}=await fixture(t);pc.check=()=>{};
 pc.state.checks.apps={at:Date.now(),items:[{id:'Vendor.Valid',name:'Valid',installed:'1',available:'2'}]};
 for(const ids of [undefined,null,[],['Vendor.Valid','Vendor.Missing'],['Vendor.Valid','--all'],['Vendor.Valid',1],Array(101).fill('Vendor.Valid')]){
  await assert.rejects(pc.act({action:'update-apps',ids}),{status:400});
 }
 pc.state.checks.apps.at=Date.now()-86400001;
 await assert.rejects(pc.act({action:'update-apps',ids:['Vendor.Valid']}),{status:409});
 assert.equal(calls.length,0);assert.equal(pc.install,null);
});

test('batch records failed and rejected installers then continues to remaining selected apps', async t => {
 const {pc}=await fixture(t);const ids=['Vendor.Fails','Vendor.Throws','Vendor.Works'];
 pc.state.checks.apps={at:Date.now(),items:ids.map(id=>({id,name:id,installed:'1',available:'2'}))};let checks=0;pc.check=()=>{checks++;};const calls=[];
 pc.run=async(file,args)=>{const id=args[args.indexOf('--id')+1];calls.push(id);if(id==='Vendor.Throws')throw Error('Installer could not start');return{code:id==='Vendor.Fails'?9:0,stdout:'installer output',stderr:id==='Vendor.Fails'?'failure details':''};};
 await pc.act({action:'update-apps',ids});await pc.installPromise;
 assert.deepEqual(calls,ids);assert.deepEqual(pc.install.results.map(r=>r.ok),[false,false,true]);assert.equal(pc.install.results[0].code,9);assert.match(pc.install.results[0].output,/failure details/);assert.match(pc.install.results[1].message,/could not start/);
 assert.equal(pc.install.running,false);assert.equal(pc.install.failed,true);assert.equal(pc.install.completed,3);assert.match(pc.install.message,/1 completed, 2 failed/);assert.equal(checks,1);
});

test('batch deduplicates package ids without reordering them', async t => {
 const {pc,calls}=await fixture(t);pc.check=()=>{};
 pc.state.checks.apps={at:Date.now(),items:[{id:'Vendor.One',name:'One',installed:'1',available:'2'},{id:'Vendor.Two',name:'Two',installed:'1',available:'2'}]};
 await pc.act({action:'update-apps',ids:['Vendor.Two','Vendor.One','Vendor.Two']});await pc.installPromise;
 assert.equal(pc.install.total,2);assert.deepEqual(calls.map(c=>c.args[c.args.indexOf('--id')+1]),['Vendor.Two','Vendor.One']);
});

test('update history persists progress, final results and survives a new panel instance', async t => {
 const {pc,dataDir}=await fixture(t);pc.check=()=>{};
 pc.state.checks.apps={at:Date.now(),items:[{id:'Vendor.History',name:'History app',installed:'1',available:'2'}]};
 let finish,started;const running=new Promise(resolve=>{started=resolve;});pc.run=async()=>{started();await new Promise(resolve=>{finish=resolve;});return{code:0,stdout:'updated',stderr:''};};
 const r=await pc.act({action:'update-apps',ids:['Vendor.History']});await running;
 const inProgress=JSON.parse(await fs.readFile(path.join(dataDir,'pc-monitor.json'),'utf8')).updateHistory[0];
 assert.equal(inProgress.id,r.install.id);assert.equal(inProgress.running,true);assert.equal(inProgress.currentId,'Vendor.History');assert.equal(inProgress.completed,0);
 finish();await pc.installPromise;
 const restored=new PCMonitor({dataDir});await restored.ready;const history=await restored.historyView();
 assert.equal(history.batches.length,1);assert.equal(history.batches[0].status,'completed');assert.equal(history.batches[0].results[0].ok,true);assert.equal(history.batches[0].finishedAt>=history.batches[0].startedAt,true);
});

test('running history is recovered as interrupted without launching any installer', async t => {
 const {dataDir}=await fixture(t);const items=[{id:'Vendor.Done',name:'Done'},{id:'Vendor.Unknown',name:'Unknown'}];
 await fs.writeFile(path.join(dataDir,'pc-monitor.json'),JSON.stringify({updateHistory:[{id:'old-batch',status:'running',running:true,items,results:[{...items[0],ok:true}],completed:1}],checks:{apps:{at:Date.now(),items}}}));
 let calls=0;const restored=new PCMonitor({dataDir,run:async()=>{calls++;}});await restored.ready;const h=await restored.historyView();
 assert.equal(calls,0);assert.equal(h.batches[0].status,'interrupted');assert.equal(h.batches[0].running,false);assert.equal(h.batches[0].results[0].ok,true);assert.equal(h.batches[0].results[1].interrupted,true);assert.deepEqual(h.batches[0].retryableIds,['Vendor.Unknown']);
 assert.equal(JSON.parse(await fs.readFile(path.join(dataDir,'pc-monitor.json'),'utf8')).updateHistory[0].status,'interrupted');
});

test('retry failed only queues failed apps still present in a fresh catalog', async t => {
 const {pc,calls}=await fixture(t);pc.check=()=>{};
 pc.state.updateHistory=[{id:'retry-source',results:[{id:'Vendor.Done',ok:true},{id:'Vendor.Failed',ok:false},{id:'Vendor.NoLongerListed',ok:false}]}];
 pc.state.checks.apps={at:Date.now(),items:[{id:'Vendor.Done',name:'Done'},{id:'Vendor.Failed',name:'Failed'},{id:'Vendor.Unrelated',name:'Unrelated'}]};
 const result=await pc.act({action:'retry-failed',batchId:'retry-source'});await pc.installPromise;
 assert.deepEqual(result.skipped,['Vendor.NoLongerListed']);assert.deepEqual(calls.map(c=>c.args[c.args.indexOf('--id')+1]),['Vendor.Failed']);assert.equal(pc.install.retryOf,'retry-source');
 calls.length=0;pc.state.checks.apps.at=0;await assert.rejects(pc.act({action:'retry-failed',batchId:'retry-source'}),{status:409});assert.equal(calls.length,0);
 pc.state.checks.apps={at:Date.now(),items:[]};const skipped=await pc.act({action:'retry-failed',batchId:'retry-source'});assert.match(skipped.message,/No installers/);assert.equal(calls.length,0);
 await assert.rejects(pc.act({action:'retry-failed',batchId:'does-not-exist'}),{status:400});
});

test('no installer starts if the initial update history cannot be saved', async t => {
 const {pc,calls}=await fixture(t);pc.state.checks.apps={at:Date.now(),items:[{id:'Vendor.App',name:'App'}]};pc.save=async()=>{throw Error('disk full');};
 await assert.rejects(pc.act({action:'update-apps',ids:['Vendor.App']}),{status:503});assert.equal(calls.length,0);assert.equal(pc.install,null);assert.equal(pc.state.updateHistory.length,0);
});

test('notification read and snooze controls persist and reject unknown IDs/durations', async t => {
 const {pc,dataDir}=await fixture(t);pc.state.alerts=[{id:'one',text:'One',kind:'updates'},{id:'two',text:'Two',kind:'backup'}];
 await pc.act({action:'alert-acknowledge',id:'one'});await pc.act({action:'alert-snooze',id:'two',duration:3600000});
 let view=await pc.notificationsView();assert.equal(view.alerts.length,0);assert.deepEqual(view.counts,{total:2,visible:0,read:1,snoozed:1});
 const restored=new PCMonitor({dataDir});await restored.ready;view=await restored.notificationsView();assert.equal(view.alerts.length,0);assert.equal(view.allAlerts[0].read,true);assert.equal(view.allAlerts[1].status,'snoozed');
 await pc.act({action:'alert-restore',id:'one'});assert.deepEqual((await pc.notificationsView()).alerts.map(a=>a.id),['one']);
 await assert.rejects(pc.act({action:'alert-acknowledge',id:'missing'}),{status:400});await assert.rejects(pc.act({action:'alert-snooze',id:'one',duration:123}),{status:400});
 let notifications=0;pc.notify=async()=>{notifications++;};await pc.releaseSnoozedAlerts(Date.now()+3600001);assert.equal(notifications,1);assert.equal((await pc.notificationsView()).alerts.length,2);await pc.releaseSnoozedAlerts(Date.now()+3600001);assert.equal(notifications,1);
});

test('notification controls clear after an alert resolves and history stays bounded', async t => {
 const {pc}=await fixture(t);pc.state.alerts=[{id:'gpu-hot',kind:'health',text:'Hot'}];await pc.act({action:'alert-acknowledge',id:'gpu-hot'});pc.health=async()=>({disks:[],gpu:{temperature:40}});await pc.monitorHealth();assert.deepEqual(pc.state.alertControls,{});
 pc.state.updateHistory=Array.from({length:55},(_,i)=>({id:'old-'+i}));pc.install={id:'new-batch',running:false,items:[],results:[]};await pc.recordInstall();assert.equal(pc.state.updateHistory.length,50);assert.equal(pc.state.updateHistory[0].id,'new-batch');
});
