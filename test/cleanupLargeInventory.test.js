const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os');
const __CONSUMER__ = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'consumer-root-'));
const {spawnSync}=require('node:child_process'),{CleanupFileApi}=require('../cleanup-file-api');



test('real Python stdin and frozen-target observations support multi-MiB inventories with bounded input and no deletion',async()=>{
 const api=new CleanupFileApi({activity:async()=>{},transport:async()=>({ok:true,rootIdentity:{path:'/project'},target:{absolutePath:'/project/目录/📁',fingerprint:'fp',identityProbe:{'10':'十','2':'二','\ue000':'字','😀':'图',numbers:[0,-0,1,0.000001,1e-7,1e21,0.123456789]}}})});
 const preview=await api.preview({consumerRoot: __CONSUMER__, node:{kind:'remote',root:'/project',sshBinding:{hostname:'fixture',user:'fixture',port:22}},action:'move',observationMode:'managed_tmux',targets:[{relativePath:'目录/📁',destination:'clean_dir/目录/📁',type:'directory'}]});
 const fixture=path.resolve(__dirname,'cleanupLargeInventory.fixture.py'),engine=path.resolve(__dirname,'../cleanup-files.py');
 const child=spawnSync(process.platform==='win32'?'python':'python3',['-B','-X','utf8',fixture,engine],{input:JSON.stringify({target:preview.targets[0],digest:preview.targetDigests[0]}),encoding:'utf8',timeout:10000,windowsHide:true});
 assert.equal(child.status,0,child.stderr||child.error?.message||child.stdout);
 assert.deepEqual(JSON.parse(child.stdout),{ok:true,largeInput:true,compactProgress:true,tamperRejected:true,noDeletion:true});
});

test('Linux large inventories retain compact observations and guarded child execution (deletion mocked)',{skip:process.platform!=='win32'},()=>{
 const fixture=path.resolve(__dirname,'cleanupLargeInventory.fixture.py'),engine=path.resolve(__dirname,'../cleanup-files.py'),linux=value=>'/mnt/'+value[0].toLowerCase()+value.slice(2).replace(/\\/g,'/');
 const child=spawnSync('wsl.exe',['--distribution',process.env.SIMPLE_TEST_WSL_DISTRO||'Ubuntu-Codex','--exec','python3',linux(fixture),linux(engine)],{encoding:'utf8',timeout:10000,windowsHide:true});
 assert.equal(child.status,0,child.stderr||child.error?.message||child.stdout);
 assert.deepEqual(JSON.parse(child.stdout),{ok:true,largeInput:true,compactProgress:true,tamperRejected:true,noDeletion:true});
});
