'use strict';
// Read-only UI review of the running panel. Uses a disposable headless browser profile.
const fs = require('node:fs/promises'); const path = require('node:path'); const { spawn } = require('node:child_process'); const { setTimeout: delay } = require('node:timers/promises'); const assert = require('node:assert/strict');
const { pagePaths } = require('../public/navigation');
const root = path.resolve(__dirname, '..'), output = path.join(root, '.test-tmp/batch-update-review');
const origin = 'http://127.0.0.1:38761';
(async () => {
 await fs.mkdir(output, { recursive: true }); const profile = await fs.mkdtemp(path.join(root, '.test-tmp/panel-ui-'));
 const candidates = [process.env.MCP_TEST_BROWSER,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean);
 let exe; for(const p of candidates)try{await fs.access(p);exe=p;break;}catch{} if(!exe)throw Error('Chrome or Edge is required');
 const child = spawn(exe,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{windowsHide:true,stdio:['ignore','ignore','pipe']});
 let socket; const exceptions = [], pending = new Map(); let sequence = 0;
 try {
  const endpoint = await new Promise((resolve,reject)=>{let out='';const timeout=setTimeout(()=>reject(Error('Browser startup timed out')),20000);child.once('error',reject);child.stderr.on('data',b=>{out+=b;const m=out.match(/DevTools listening on (ws:\/\/[^\s]+)/);if(m){clearTimeout(timeout);resolve(m[1]);}});});
  const targets=await(await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json`)).json();socket=new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl);await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  socket.onmessage = e => {const m=JSON.parse(e.data);if(m.method==='Runtime.exceptionThrown')exceptions.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);if(m.id){const item=pending.get(m.id);if(item){clearTimeout(item.timer);pending.delete(m.id);m.error?item.reject(Error(JSON.stringify(m.error))):item.resolve(m.result);}}};
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error(`CDP timed out: ${method}`));},20000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
  const until=async expression=>{for(let i=0;i<80;i++){if(await evaluate(expression))return;await delay(100);}throw Error('UI did not become ready: '+expression);};
  const navigate=async route=>{await send('Page.navigate',{url:origin+route});await until(`document.querySelector('h1') && location.pathname===${JSON.stringify(route)}`);};
  const checkWidth=async route=>{const r=await evaluate(`({width:innerWidth,scroll:document.documentElement.scrollWidth})`);assert(r.scroll<=r.width+1,`${route} horizontal overflow ${JSON.stringify(r)}`);};
  const screenshot=async name=>{const r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(path.join(output,name+'.png'),Buffer.from(r.data,'base64'));};
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1050,deviceScaleFactor:1,mobile:false});
  await send('Page.addScriptToEvaluateOnNewDocument',{source: "(()=>{\n const originalFetch=window.fetch.bind(window),timer=window.setTimeout.bind(window);\n window.setTimeout=(fn,ms,...args)=>timer(fn,ms===15000?1000:ms===2000?200:ms,...args);\n const items=Array.from({length:6},(_,i)=>({id:'Example.App'+(i+1),name:'Example app '+(i+1),installed:'1.0',available:'2.0'}));\n window.batchTest={settings:{daily:true,desktop:true,startup:true},checks:{apps:{at:Date.now(),items,note:'Browser test fixture. No real software will be updated.'},windows:{items:[]},driver:{},backup:{}},alerts:[],checkedAt:Date.now(),job:null,install:null,health:{cpu:10,os:'Windows test fixture',ramTotal:32*1024**3,ramFree:20*1024**3,disks:[],gpu:null}};\n window.batchRequests=[];\n const json=d=>new Response(JSON.stringify(d),{status:200,headers:{'Content-Type':'application/json'}});\n window.fetch=async(url,options)=>{\n  if(url==='/api/pc/status')return json(window.batchTest);\n  if(url==='/api/pc/notifications')return json({alerts:[]});\n  if(url==='/api/pc/action'){\n   const body=JSON.parse(options.body);window.batchRequests.push(body);\n   if(body.action!=='update-apps')throw Error('Unexpected test mutation: '+body.action);\n   const queued=body.ids.map(id=>items.find(i=>i.id===id));\n   window.batchTest.install={running:true,total:queued.length,completed:0,current:queued[0].name,currentId:queued[0].id,items:queued,results:[],message:'Updating '+queued[0].name};\n   return json({message:'Started selected updates.',install:window.batchTest.install});\n  }\n  if(options?.method==='POST')throw Error('Unexpected real write blocked by UI test');\n  return originalFetch(url,options);\n };\n})()"});

  await navigate('/pc/updates');await until('document.querySelectorAll("[data-select-update]").length===6');
  const chooseFive=()=>evaluate('Array.from(document.querySelectorAll("[data-select-update]")).slice(0,5).forEach(box=>box.click())');
  await chooseFive();await delay(1300);
  assert.equal(await evaluate('document.querySelectorAll("[data-select-update]:checked").length'),5,'Polling lost selection');
  assert(await evaluate('document.querySelector(".pc-select-all").indeterminate'),'Select-all checkbox did not reflect partial selection');
  await evaluate('document.querySelector("#pc-programs").scrollIntoView({block:"start"})');await screenshot('five-selected-desktop');
  await evaluate('document.querySelector(".pc-selection-bar .primary").click()');await until('document.querySelector("dialog").open');
  assert.equal(await evaluate('document.querySelectorAll(".pc-update-confirm li").length'),5);
  assert.equal(await evaluate('document.activeElement.textContent'),'Cancel');
  await evaluate('document.querySelector("dialog .quiet").click()');await delay(100);
  assert.equal(await evaluate('window.batchRequests.length'),0,'Cancel submitted an update');
  assert.equal(await evaluate('document.querySelectorAll("[data-select-update]:checked").length'),5);
  await evaluate('document.querySelector(".pc-select-all").click()');assert.equal(await evaluate('document.querySelectorAll("[data-select-update]:checked").length'),6);
  await evaluate('document.querySelector(".pc-selection-bar .quiet").click()');assert.equal(await evaluate('document.querySelectorAll("[data-select-update]:checked").length'),0);
  await chooseFive();await evaluate('document.querySelector(".pc-selection-bar .primary").click()');await until('document.querySelector("dialog").open');
  await screenshot('confirmation-desktop');await evaluate('document.querySelector("dialog .primary").click()');await until('window.batchRequests.length===1');
  assert.deepEqual(await evaluate('window.batchRequests[0]'),{action:'update-apps',ids:Array.from({length:5},(_,i)=>'Example.App'+(i+1))});
  assert(await evaluate('Array.from(document.querySelectorAll("[data-select-update]")).every(box=>box.disabled)'),'Selection did not lock during the queue');
  await until('document.querySelector(".pc-install-progress").textContent.includes("Queued")');
  await screenshot('queue-desktop');
  await evaluate('batchTest.install.running=false;batchTest.install.completed=5;batchTest.install.current=null;batchTest.install.currentId=null;batchTest.install.message="Selected updates finished: 4 completed, 1 failed.";batchTest.install.results=batchTest.install.items.map((item,i)=>({...item,ok:i!==2,message:i===2?"Update did not complete.":"Update command completed.",output:"Test installer output"}));');
  await until('document.querySelector(".pc-install-progress").textContent.includes("4 completed, 1 failed")');
  assert.equal(await evaluate('document.querySelectorAll("[data-select-update]:checked").length'),0);
  assert.equal(await evaluate('document.querySelectorAll(".pc-install-results > li").length'),5);
  await screenshot('results-desktop');
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await checkWidth('/pc/updates');
  await evaluate('document.querySelector("#pc-programs").scrollIntoView({block:"start"})');await screenshot('selection-mobile');
  assert.deepEqual(exceptions,[]);
  console.log('Batch UI passed: five selections survive refresh, select all/clear, cancel does not submit, exact selected payload, queue locking/progress and per-app failure results, mobile layout. No live installs.');
 } finally { socket?.close();child.kill(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
