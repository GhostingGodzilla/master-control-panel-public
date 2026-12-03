'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const path=require('node:path');
const {ProjectBackups}=require('../lib/project-backups');
async function fixture(t) {
 const root=await fs.mkdtemp(path.join(__dirname,'../.test-tmp/project-backup-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source');await fs.mkdir(path.join(source,'.git'),{recursive:true});await fs.writeFile(path.join(source,'hello.js'),'module.exports = 42;');await fs.mkdir(path.join(source,'node_modules'));await fs.writeFile(path.join(source,'node_modules','large.txt'),'excluded');
 const registry={projects:[{id:'code',name:'Example code',path:source},{id:'live-server',name:'Server',path:source,git:false}]};
 const backup=new ProjectBackups({dataDir:path.join(root,'data'),registry});await backup.ready;
 return{backup,root,source,destination:path.join(root,'backups')};
}
test('backup settings reject roots, source overlap, unknown sources and linked paths',async t=>{
 const {backup,root,source,destination}=await fixture(t);const settings={action:'settings',enabled:true,destination,sourceIds:['code'],keep:3};
 await assert.rejects(backup.act({...settings,destination:path.parse(root).root}),{status:400});
 await assert.rejects(backup.act({...settings,destination:path.join(source,'backups')}),{status:400});
 await assert.rejects(backup.act({...settings,sourceIds:['live-server']}),{status:400});
 await fs.symlink(source,path.join(root,'junction'),'junction');
 await assert.rejects(backup.act({...settings,destination:path.join(root,'junction','backups')}),{status:400});
 assert.equal(backup.state.settings.enabled,false);
});
test('real archive round trip excludes dependencies and restores into a separate folder',async t=>{
 const {backup,source,destination}=await fixture(t);await backup.act({action:'settings',enabled:false,destination,sourceIds:['code'],keep:3});
 await backup.act({action:'backup'});await backup.operation;
 assert.equal(backup.busy,false);assert.equal(backup.job.results[0]?.ok,true,JSON.stringify(backup.job));assert.equal(backup.state.archives.length,1);assert.equal(backup.state.archives[0].files,1);
 await fs.writeFile(path.join(source,'hello.js'),'new version in original');
 await backup.act({action:'restore',id:backup.state.archives[0].id});await backup.operation;
 assert.equal(backup.job.type,'restore');assert(backup.job.path,JSON.stringify(backup.job));
 assert.equal(await fs.readFile(path.join(backup.job.path,'hello.js'),'utf8'),'module.exports = 42;');
 assert.equal(await fs.readFile(path.join(source,'hello.js'),'utf8'),'new version in original');
 await assert.rejects(fs.access(path.join(backup.job.path,'node_modules')),{code:'ENOENT'});
 const record=backup.state.archives[0];await fs.appendFile(path.join(destination,'archives',record.id+'.zip'),'tampered');
 await backup.act({action:'restore',id:record.id});await backup.operation;assert.match(backup.job.error,/checksum/);
});
test('retention removes only archives recorded as owned in the configured folder',async t=>{
 const {backup,destination}=await fixture(t);await backup.act({action:'settings',enabled:false,destination,sourceIds:['code'],keep:3});await fs.mkdir(path.join(destination,'archives'),{recursive:true});const unrelated=path.join(destination,'archives','my-existing-backup.zip');await fs.writeFile(unrelated,'keep me');
 for(let i=0;i<4;i++){await backup.act({action:'backup'});await backup.operation;assert(!backup.job.error,JSON.stringify(backup.job));}
 assert.equal(backup.state.archives.length,3);assert.equal(await fs.readFile(unrelated,'utf8'),'keep me');
 assert.equal((await fs.readdir(path.join(destination,'archives'))).filter(n=>n.endsWith('.zip')).length,4);
});
test('archive verification rejects traversal names before extracting',async t=>{
 const {backup}=await fixture(t);backup.run=async()=>({code:0,stdout:'../outside.txt\n'});await assert.rejects(backup.verify('unused.zip'),/unsafe paths/);
});
test('panel data uses a whitelist and omits models, logs and temporary process state',async t=>{
 const {backup,root,destination}=await fixture(t);const panel=path.join(root,'panel');await fs.mkdir(path.join(panel,'.mcp-data'),{recursive:true});await fs.writeFile(path.join(panel,'projects.json'),'{}');await fs.writeFile(path.join(panel,'.mcp-data','daily-hub.json'),'{"tasks":["remember"]}');await fs.writeFile(path.join(panel,'.mcp-data','turbo.json'),'transient process state');await fs.writeFile(path.join(panel,'.mcp-data','panel.log'),'log');
 backup.registry.root=panel;const sources=await backup.sources();assert(sources.some(s=>s.id==='panel-data'));
 await backup.act({action:'settings',enabled:false,destination,sourceIds:['panel-data'],keep:3});await backup.act({action:'backup'});await backup.operation;assert.equal(backup.job.results[0].ok,true,JSON.stringify(backup.job));const record=backup.state.archives[0];assert.equal(record.files,2);
 await backup.act({action:'restore',id:record.id});await backup.operation;const target=backup.job.path;assert.equal(await fs.readFile(path.join(target,'.mcp-data','daily-hub.json'),'utf8'),'{"tasks":["remember"]}');await assert.rejects(fs.access(path.join(target,'.mcp-data','turbo.json')),{code:'ENOENT'});await assert.rejects(fs.access(path.join(target,'.mcp-data','panel.log')),{code:'ENOENT'});
});
test('linked source entries are not followed into other folders',async t=>{
 const {backup,root,source,destination}=await fixture(t);const outside=path.join(root,'outside');await fs.mkdir(outside);await fs.writeFile(path.join(outside,'private.txt'),'outside project');await fs.symlink(outside,path.join(source,'link'),'junction');
 await backup.act({action:'settings',enabled:false,destination,sourceIds:['code'],keep:3});await backup.act({action:'backup'});await backup.operation;assert.equal(backup.job.results[0].ok,true,JSON.stringify(backup.job));assert.equal(backup.state.archives[0].files,1);
});
