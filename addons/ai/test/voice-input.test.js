'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../public/voice-input.js'),'utf8');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};}
function stream(){const track={stops:0,stop(){this.stops++;}};return{track,getTracks:()=>[track]};}
class Element {
 constructor(){this.children=[];this.value='Original draft';this.readOnly=false;this.maxLength=16000;this.selectionStart=this.selectionEnd=this.value.length;}
 append(...items){this.children.push(...items);}setAttribute(){}dispatchEvent(){}focus(){}setSelectionRange(a,b){this.selectionStart=a;this.selectionEnd=b;}
}
async function fixture(options={}){
 const recorders=[],calls=[],busy=[];
 class Recorder {
  constructor(audio){this.stream=audio;this.state='inactive';this.mimeType='audio/webm';recorders.push(this);}
  start(){this.state='recording';}stop(){this.state='inactive';}
  emitData(){this.ondataavailable?.({data:new Blob(['audio'])});}emitStop(){return this.onstop?.();}
 }
 class Context {async decodeAudioData(){return options.decode ? options.decode() : {duration:1};}async close(){}}
 class Offline {constructor(channels,length){this.length=length;this.destination={};}createBufferSource(){return{connect(){},start(){}};}async startRendering(){return{getChannelData:()=>new Float32Array(this.length)};}}
 const sandbox={window:{MediaRecorder:Recorder,AudioContext:Context,OfflineAudioContext:Offline},MediaRecorder:Recorder,AudioContext:Context,OfflineAudioContext:Offline,
  navigator:{mediaDevices:{getUserMedia:options.getUserMedia||(async()=>stream())}},document:{createElement:()=>new Element()},Blob,DataView,Uint8Array,Float32Array,AbortController,Event,btoa:s=>Buffer.from(s,'binary').toString('base64'),setTimeout,clearTimeout,
  fetch:async(url,request)=>{calls.push({url,request});if(url.endsWith('speech-status'))return{json:async()=>({ready:true})};return{ok:true,json:async()=>({text:'Transcribed words'})};}};
 vm.runInNewContext(source,sandbox);const input=new Element();const voice=sandbox.window.PanelVoice.attach(input,v=>busy.push(v));await flush();
 const [start,cancel,status,recovery]=voice.element.children;return{voice,input,start,cancel,status,recovery,recorders,calls,busy};
}
test('voice cancellation cannot let an old stop event reset a new recording',async t=>{
 const f=await fixture();t.after(()=>f.voice.dispose());
 await f.start.onclick();const old=f.recorders[0];old.emitData();f.cancel.onclick();
 await f.start.onclick();const next=f.recorders[1];old.emitData();await old.emitStop();
 assert.equal(f.start.textContent,'Stop and insert');assert.equal(f.start.disabled,false);assert.equal(f.input.readOnly,true);assert.equal(next.stream.track.stops,0);assert.equal(f.calls.filter(c=>c.url.endsWith('/transcribe')).length,0);
 f.voice.dispose();assert.equal(next.stream.track.stops,1);
});
test('voice can be canceled while microphone permission is pending and releases late streams',async t=>{
 const pending=deferred(),audio=stream();const f=await fixture({getUserMedia:()=>pending.promise});t.after(()=>f.voice.dispose());
 const opening=f.start.onclick();assert.equal(f.cancel.hidden,false);f.cancel.onclick();pending.resolve(audio);await opening;
 assert.equal(audio.track.stops,1);assert.equal(f.recorders.length,0);assert.equal(f.input.value,'Original draft');assert.equal(f.start.textContent,'Record voice');assert.equal(f.input.readOnly,false);
});
test('leaving during audio decode prevents a later upload and preserves chat busy state',async()=>{
 const decoding=deferred();const f=await fixture({decode:()=>decoding.promise});
 await f.start.onclick();f.recorders[0].emitData();await f.start.onclick();const finishing=f.recorders[0].emitStop();await flush();
 f.voice.setChatBusy(true);f.voice.dispose();decoding.resolve({duration:1});await finishing;
 assert.equal(f.calls.filter(c=>c.url.endsWith('/transcribe')).length,0);assert.equal(f.input.value,'Original draft');assert.equal(f.input.readOnly,true);assert.equal(f.start.disabled,true);
});
test('voice inserts a finished transcription once and keeps chat controls locked while chat is busy',async t=>{
 const f=await fixture();t.after(()=>f.voice.dispose());await f.start.onclick();f.recorders[0].emitData();await f.start.onclick();await f.recorders[0].emitStop();
 assert.equal(f.input.value,'Original draft Transcribed words');assert.equal(f.calls.filter(c=>c.url.endsWith('/transcribe')).length,1);assert.deepEqual(f.busy,[true,false]);
 f.voice.setChatBusy(true);assert.equal(f.start.disabled,true);assert.equal(f.input.readOnly,true);f.voice.setChatBusy(false);assert.equal(f.input.readOnly,false);
});

