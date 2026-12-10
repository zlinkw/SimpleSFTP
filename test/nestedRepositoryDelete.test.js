const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const __CONSUMER__ = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'consumer-root-'));
const {spawnSync}=require('node:child_process');
const {CleanupFileApi}=require('../cleanup-file-api');

test('ordinary subtree deletion protects nested git, main git and unsafe paths (deletion mocked)',()=>{
 const fixture=path.resolve(__dirname,'nestedRepositoryDelete.fixture.py'),engine=path.resolve(__dirname,'../cleanup-files.py');
 const proc=spawnSync(process.platform==='win32'?'python':'python3',['-B','-X','utf8',fixture,engine],{encoding:'utf8',timeout:10000,windowsHide:true});
 assert.equal(proc.status,0,proc.error?.message||proc.stderr||proc.stdout);
 assert.deepEqual(JSON.parse(proc.stdout),{ok:true,nestedGitProtected:true,mainGitProtected:true,guardsRetained:true,mockedDeletion:true});
});

test('real engine content preview rejects protected descendants without mutation',async()=>{
 // realpathSync, like the engine's root identity check, so the expectation is byte-exact.
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'nested-error-path-'))),relativePath='repos/cpsc',blocked=path.join(root,'repos','cpsc','clean_dir');fs.mkdirSync(blocked,{recursive:true});
 const api=new CleanupFileApi({storageRoot:path.join(root,'state'),transport:async request=>{
  assert.ok(request.action==='batch-inspect','confirmed fast preview must stay on the read-only entry route');
  const result=spawnSync(process.platform==='win32'?'python':'python3',['-B','-X','utf8',path.resolve(__dirname,'../cleanup-files.py')],{input:JSON.stringify(request),encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(result.status,0,result.error?.message||result.stderr);return JSON.parse(result.stdout);
 }});
 await assert.rejects(api.preview({consumerRoot: __CONSUMER__, node:{kind:'local',root},action:'delete',authorizationMode:'confirmed_paths',targets:[{relativePath,type:'directory'}]}),
  error=>error.code==='PROTECTED_DESCENDANT');
 assert.ok(fs.existsSync(blocked));
 assert.equal(fs.readdirSync(blocked).length,0);
});

test('cleanup API preserves exact blocking path, code and reason without leaking unrelated error fields',async()=>{
 const api=new CleanupFileApi({storageRoot:path.join(os.tmpdir(),'unused-subtree-errors'),transport:async()=>({ok:false,error:{code:'PROTECTED_DESCENDANT',message:'/project/repos/cpsc/clean_dir',blockingPath:'/project/repos/cpsc/clean_dir',reason:'归档区受保护',token:'must-not-leak'}})});
 await assert.rejects(api.checked({}),error=>{assert.equal(error.code,'PROTECTED_DESCENDANT');assert.equal(error.apiData.blockingPath,'/project/repos/cpsc/clean_dir');assert.equal(error.apiData.reason,'归档区受保护');assert.equal(error.apiData.token,undefined);return true;});
});

test('nested-repository preview remains bound to two exact path confirmations',async()=>{
 let mutations=0;
 const api=new CleanupFileApi({storageRoot:path.join(os.tmpdir(),'nested-confirm-'+Date.now()),ledgerLease:async()=>({assertHeld:async()=>{},release:async()=>{}}),
 classifyBranchCleanup:async()=>({kind:'ordinary'}),inspectLocalControl:async()=>({root:'/control',programs:{}}),
 prepareLocalControl:async()=>({path:'/control'}),lease:async(node,targets,run)=>run(),transport:async request=>{
  if(request.action==='batch-inspect')return {ok:true,rootIdentity:{path:'/project'},capabilities:{confirmedContentSnapshot:1},metrics:{entryReads:request.targets.length},
   targets:request.targets.map(t=>({relativePath:t.relativePath,type:t.type,absolutePath:'/project/'+t.relativePath,device:'7',inode:'9',fingerprint:'a'.repeat(64),inventory:[]}))};
  if(request.action==='delete-fast'){mutations++;return {ok:true,rootIdentity:{path:'/project'},receipt:{operationId:request.operationId,action:'delete-fast',phase:'completed',metrics:{},receipts:request.entries.map(e=>({relativePath:e.relativePath,mode:'removed'}))}};}
  if(request.action==='batch-verify')return {ok:true,rootIdentity:{path:'/project'},targets:request.entries.map(e=>({...e,status:'gone'}))};
  assert.fail(request.action);
 }});
 const preview=await api.preview({consumerRoot: __CONSUMER__, node:{kind:'local',root:'/project'},action:'delete',authorizationMode:'confirmed_paths',targets:[{relativePath:'repos/cpsc',destination:'clean_dir/repos/cpsc',type:'directory'}]});
 assert.equal(preview.safety.contentHash,1);
 assert.equal(preview.targets[0].isolationAbsolutePath,undefined);
 for(const phase of [1,2]){await assert.rejects(api.execute({consumerRoot: __CONSUMER__, token:preview.token,digest:preview.digest,index:0}),/HUMAN_REVIEW_REQUIRED/);await api.confirm({consumerRoot: __CONSUMER__, token:preview.token,digest:preview.digest,phase,confirm:true,exactTargets:['/project/repos/cpsc']},true);}
 assert.equal(mutations,0);
 await api.finishHumanReview([{consumerRoot:__CONSUMER__,token:preview.token,digest:preview.digest}], 'a'.repeat(32),()=>true);
 await api.execute({consumerRoot: __CONSUMER__, token:preview.token,digest:preview.digest,index:0});assert.equal(mutations,1);
});
