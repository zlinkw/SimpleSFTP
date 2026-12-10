const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os');
const __CONSUMER__ = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'consumer-root-'));
const {spawnSync}=require('node:child_process');
const {CleanupFileApi}=require('../cleanup-file-api');
test('confirmed paths unlink hardlinked backups across frozen job batches without touching other aliases',()=>{
  const fixture=path.resolve(__dirname,'confirmedHardlinkDelete.fixture.py'),engine=path.resolve(__dirname,'../cleanup-files.py');
  const linux=p=>'/mnt/'+p[0].toLowerCase()+p.slice(2).replace(/\\/g,'/');
  const args=process.platform==='win32'?['--distribution',process.env.SIMPLE_TEST_WSL_DISTRO||'Ubuntu-Codex','--exec','python3',linux(fixture),linux(engine)]:[fixture,engine];
  const result=spawnSync(process.platform==='win32'?'wsl.exe':'python3',args,{encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(result.status,0,result.stderr||result.stdout);assert.deepEqual(JSON.parse(result.stdout),{ok:true,aliasesPreserved:true,changedContentRejected:true});
});

test('confirmed-path deletion ignores task/owner activity gates but still requires both exact-path approvals',async()=>{
  let removed=false,mutations=0,leases=0;
  const api=new CleanupFileApi({storageRoot:path.join(os.tmpdir(),'confirmed-path-'+Date.now()),
    ledgerLease:async()=>({assertHeld:async()=>{},release:async()=>{}}),
    classifyBranchCleanup:async()=>({kind:'ordinary'}),
    inspectLocalControl:async()=>({root:'/control',programs:{}}),prepareLocalControl:async()=>({path:'/control'}),
    activity:async()=>assert.fail('task/cache activity cannot gate explicit paths'),
    // v1.9: the whole confirmed batch mutates under the single-writer lease
    // exactly once; task/owner ACTIVITY must still never gate explicit paths.
    lease:async(node,targets,run)=>{leases++;return run();},
    transport:async request=>{
      if(request.action==='batch-inspect'){assert.equal(request.authorizationMode,'confirmed_paths');
        for(const target of request.targets){assert.equal(target.expectedOwner,undefined);assert.equal(target.expectedSha256,undefined);}
        return {ok:true,rootIdentity:{path:'/fixture'},capabilities:{confirmedPathFastDelete:1,batchEntryInspect:1,confirmedContentSnapshot:1},
          metrics:{entryReads:request.targets.length},
          targets:request.targets.map(t=>({relativePath:t.relativePath,type:t.type,absolutePath:'/fixture/'+t.relativePath,device:'7',inode:'9',fingerprint:'a'.repeat(64),inventory:[]}))};}
      if(request.action==='delete-fast'){assert.equal(request.authorizationMode,'confirmed_paths');removed=true;mutations++;
        return {ok:true,rootIdentity:{path:'/fixture'},receipt:{operationId:request.operationId,action:'delete-fast',phase:'completed',metrics:{groups:1,unlinkedFiles:1,renames:1,treeDirsRemoved:1},
          receipts:request.entries.map(entry=>({relativePath:entry.relativePath,mode:'removed'}))}};}
      if(request.action==='batch-verify')return {ok:true,rootIdentity:{path:'/fixture'},targets:request.entries.map(entry=>({...entry,status:'gone'}))};
      assert.fail(request.action);
    }});
  const p=await api.preview({consumerRoot: __CONSUMER__, node:{kind:'local',root:'/fixture'},action:'delete',authorizationMode:'confirmed_paths',targets:[{
    relativePath:'output/job',type:'directory',expectedOwner:{obsolete:true},expectedSha256:'old-hash'}]});
  assert.equal(p.safety.confirmedPathDeletion,1);
  await assert.rejects(api.execute({consumerRoot: __CONSUMER__, token:p.token,digest:p.digest,index:0}),/HUMAN_REVIEW_REQUIRED/);
  await api.confirm({consumerRoot: __CONSUMER__, token:p.token,digest:p.digest,phase:1,confirm:true,exactTargets:['/fixture/output/job']},true);
  await assert.rejects(api.execute({consumerRoot: __CONSUMER__, token:p.token,digest:p.digest,index:0}),/HUMAN_REVIEW_REQUIRED/);
  await assert.rejects(api.confirm({consumerRoot: __CONSUMER__, token:p.token,digest:p.digest,phase:2,confirm:true,exactTargets:['/fixture/other']},true),/CONFIRM_REQUIRED/);
  await api.confirm({consumerRoot: __CONSUMER__, token:p.token,digest:p.digest,phase:2,confirm:true,exactTargets:['/fixture/output/job']},true);
  await api.finishHumanReview([{consumerRoot:__CONSUMER__,token:p.token,digest:p.digest}], 'a'.repeat(32),()=>true);
  await api.execute({consumerRoot: __CONSUMER__, token:p.token,digest:p.digest,index:0});assert.equal(mutations,1);assert.equal(removed,true);assert.equal(leases,1);
});
test('real executor keeps canonical-parent/type/link/content guards while ignoring stale metadata for explicit deletion',()=>{
  const fixture=path.resolve(__dirname,'confirmedPathDelete.fixture.py'),engine=path.resolve(__dirname,'../cleanup-files.py');
  const linux=p=>'/mnt/'+p[0].toLowerCase()+p.slice(2).replace(/\\/g,'/');
  const args=process.platform==='win32'?['--distribution',process.env.SIMPLE_TEST_WSL_DISTRO||'Ubuntu-Codex','--exec','python3',linux(fixture),linux(engine)]:[fixture,engine];
  const proc=spawnSync(process.platform==='win32'?'wsl.exe':'python3',args,{encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(proc.status,0,proc.stderr||proc.stdout);assert.deepEqual(JSON.parse(proc.stdout),{ok:true,exactPathDeleted:true,guardsRetained:true});
});
test('维护后台删除入口不改写通用两次确认链：永久删除 token 被拒、阶段语义原样保留',async()=>{
  let mutations=0;
  const JOBREL='clean_dir/job-'+'a'.repeat(48)+'/output/job';
  const api=new CleanupFileApi({storageRoot:path.join(os.tmpdir(),'confirmed-maint-'+Date.now()),
    ledgerLease:async()=>({assertHeld:async()=>{},release:async()=>{}}),
    classifyBranchCleanup:async()=>({kind:'ordinary'}),
    inspectLocalControl:async()=>({root:'/control',programs:{}}),prepareLocalControl:async()=>({path:'/control'}),
    activity:async()=>({}), lease:async(_node,_targets,run)=>run(),
    transport:async request=>{
      if(request.action==='batch-inspect')return {ok:true,rootIdentity:{path:'/fixture'},capabilities:{confirmedPathFastDelete:1,batchEntryInspect:1,confirmedContentSnapshot:1},
        metrics:{entryReads:request.targets.length},targets:request.targets.map(t=>({relativePath:t.relativePath,type:t.type,absolutePath:'/fixture/'+t.relativePath,device:'7',inode:'9',fingerprint:'a'.repeat(64),inventory:[]}))};
      if(request.action==='delete-fast'){mutations++;return {ok:true,receipt:{metrics:{},receipts:request.entries.map(e=>({relativePath:e.relativePath,mode:'removed'}))}};}
      if(request.action==='batch-verify')return {ok:true,rootIdentity:{path:'/fixture'},targets:request.entries.map(e=>({...e,status:'gone'}))};
      assert.fail(request.action);
    }});
  const p=await api.preview({consumerRoot:__CONSUMER__,node:{kind:'local',root:'/fixture'},action:'delete',authorizationMode:'confirmed_paths',
    targets:[{relativePath:JOBREL,type:'directory',destination:JOBREL}]});
  await assert.rejects(api.isolatedMaintenanceDelete({token:p.token,digest:p.digest}),error => error.code === 'NOT_ISOLATION_TOKEN',
    '通用永久删除 token 拿不到维护通道：两次确认人工链是它唯一的入口');
  await assert.rejects(api.execute({consumerRoot:__CONSUMER__,token:p.token,digest:p.digest,index:0}),error => error.code === 'HUMAN_REVIEW_REQUIRED');
  await api.confirm({consumerRoot:__CONSUMER__,token:p.token,digest:p.digest,phase:1,confirm:true,exactTargets:['/fixture/'+JOBREL]},true);
  await assert.rejects(api.execute({consumerRoot:__CONSUMER__,token:p.token,digest:p.digest,index:0}),error => error.code === 'HUMAN_REVIEW_REQUIRED',
    '只完成一次确认仍不得执行永久删除——新入口没有放松既有确认语义');
  assert.equal(mutations,0,'维护入口与确认链的拒绝都发生在任何 mutation 之前');
  // 登记形状之外的目的地无法借维护通道进入：派生集合逐条等值检查在 API 层先行拒绝。
  const forged=await api.preview({consumerRoot:__CONSUMER__,node:{kind:'local',root:'/fixture'},action:'delete',authorizationMode:'confirmed_paths',
    targets:[{relativePath:JOBREL,type:'directory',destination:'clean_dir/job-'+'a'.repeat(48)+'/output/other'}]}).then(()=>null,error=>error);
  assert.match(String(forged&&forged.code),/UNSAFE_DESTINATION/,'destination 与 relativePath 不逐条等值的永久删除预览仍被拒');
});
