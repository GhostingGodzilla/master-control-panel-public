'use strict';
const fs = require('node:fs/promises'); const path = require('node:path'); const win = require('../../../lib/winproc');
const MAX_AUDIO_BYTES = 44 + 16000 * 2 * 60;
const fail = (status, message) => Object.assign(new Error(message), { status });
function decodeAudio(value) {
 if (typeof value !== 'string' || value.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4) throw fail(400, 'Record up to 60 seconds of audio.');
 const b = Buffer.from(value, 'base64');
 if (b.length < 3244 || b.length > MAX_AUDIO_BYTES || b.toString('ascii',0,4) !== 'RIFF' || b.toString('ascii',8,12) !== 'WAVE' || b.toString('ascii',12,16) !== 'fmt ' || b.readUInt32LE(16)!==16 || b.readUInt16LE(20)!==1 || b.readUInt16LE(22)!==1 || b.readUInt32LE(24)!==16000 || b.readUInt32LE(28)!==32000 || b.readUInt16LE(32)!==2 || b.readUInt16LE(34)!==16 || b.toString('ascii',36,40)!=='data' || b.readUInt32LE(40)!==b.length-44 || b.readUInt32LE(4)!==b.length-8 || (b.length-44)%2) throw fail(400, 'Audio must be a valid 16 kHz mono PCM WAV recording, up to 60 seconds.');
 let energy = 0; for(let i=44;i<b.length;i+=2) energy += (b.readInt16LE(i)/32768)**2;
 if (Math.sqrt(energy / ((b.length-44)/2)) < .001) throw fail(422, 'No speech was detected. Check your microphone and try again.');
 return b;
}
class SpeechInput {
 constructor({ dataDir, run = win.run }) { this.dir=path.join(dataDir,'speech');this.run=run;this.busy=false; }
 async status() { try { await Promise.all(['whisper-cli.exe','ggml-base.bin'].map(n=>fs.access(path.join(this.dir,n)))); return { ready:true, busy:this.busy, local:true, maxSeconds:60 }; } catch { return {ready:false,busy:this.busy,error:'Local speech files are missing. Run node scripts/setup-speech.js.'}; } }
 async transcribe(body) {
  if (this.busy) throw fail(409,'Another recording is being transcribed. Try again shortly.');
  const audio=decodeAudio(body.audio); if (!(await this.status()).ready) throw fail(503,'Local speech runtime is unavailable.');
  if(this.busy) throw fail(409,'Another recording is being transcribed.');this.busy=true;let folder;
  try {
   folder=await fs.mkdtemp(path.join(this.dir,'recording-')); const file=path.join(folder,'audio.wav'), output=path.join(folder,'transcript');await fs.writeFile(file,audio);
   const r=await this.run(path.join(this.dir,'whisper-cli.exe'),['-m',path.join(this.dir,'ggml-base.bin'),'-f',file,'-l','en','-t','4','-otxt','-of',output,'-nt','-ng','-np'],{timeout:180000});
   if(r.code) throw fail(503,'Local transcription failed. Please try a shorter recording.');
   const text=(await fs.readFile(output+'.txt','utf8')).trim();
   if(!text || /^\[.*\]$/.test(text) || /^\(.*\)$/.test(text)) throw fail(422,'No clear speech was detected. Please try again.');
   return {text};
  } finally { try { if(folder) await fs.rm(folder,{recursive:true,force:true}); } finally { this.busy=false; } }
 }
}
module.exports={SpeechInput,decodeAudio,MAX_AUDIO_BYTES};
