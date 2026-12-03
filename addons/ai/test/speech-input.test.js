'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const path=require('node:path');const {SpeechInput,decodeAudio}=require('../lib/speech-input');
function wav() {const b=Buffer.alloc(44+32000);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(32000,40);for(let i=44;i<b.length;i+=2)b.writeInt16LE(Math.round(Math.sin(i/20)*5000),i);return b;}
test('speech validation rejects silence, oversized and malformed audio before inference',()=>{
 const b=wav();assert.equal(decodeAudio(b.toString('base64')).length,b.length);
 for(const data of ['',null,'!!!','A'.repeat(3000000),Buffer.from('not wav').toString('base64')])assert.throws(()=>decodeAudio(data),{status:400});
 const bad=Buffer.from(b);bad.writeUInt32LE(48000,24);assert.throws(()=>decodeAudio(bad.toString('base64')),{status:400});
 b.fill(0,44);assert.throws(()=>decodeAudio(b.toString('base64')),{status:422});
});
test('transcription removes recordings and output after success and failure; single inference only',async t=>{
 const dir=await fs.mkdtemp(path.join(__dirname,'../../../.test-tmp/speech-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const speechDir=path.join(dir,'speech');await fs.mkdir(speechDir);await Promise.all(['whisper-cli.exe','ggml-base.bin'].map(n=>fs.writeFile(path.join(speechDir,n),'fixture')));
 let fail=false;const speech=new SpeechInput({dataDir:dir,run:async(file,args)=>{assert(args.includes('-ng'));assert(args.includes('en'));await assert.rejects(speech.transcribe({audio:wav().toString('base64')}),{status:409});if(fail)return{code:1};await fs.writeFile(args[args.indexOf('-of')+1]+'.txt','A local transcription.');return{code:0};}});
 assert.deepEqual(await speech.transcribe({audio:wav().toString('base64')}),{text:'A local transcription.'});assert(!(await fs.readdir(speechDir)).some(n=>n.startsWith('recording-')));
 fail=true;await assert.rejects(speech.transcribe({audio:wav().toString('base64')}),{status:503});assert.equal(speech.busy,false);assert(!(await fs.readdir(speechDir)).some(n=>n.startsWith('recording-')));
});
