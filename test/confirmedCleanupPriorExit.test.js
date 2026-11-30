const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {CleanupFileApi}=require('../cleanup-file-api');

test('confirmed delete observes a conflicting old batch and requires its actual exit',async()=>{
  const root=process.cwd(),token='e'.repeat(48),prior='f'.repeat(48),identity={path:root},events=[];
  let row={token,digest:'d',consumerRoot:root,operationId:'new',node:{kind:'local',root},rootIdentity:identity,
    action:'delete',authorizationMode:'confirmed_paths',confirmations:2,batchExecuting:false,states:['pending'],
    localControlSpec:{observed:{programs:{}}},targets:[{absolutePath:path.join(root,'out'),relativePath:'out',type:'file',fingerprint:'a'.repeat(64),inventory:[]}]};
  let oldRunning=true;
  const api=new CleanupFileApi({storageRoot:root,activity:async()=>{},lease:async(_node,_targets,run)=>run(),
    inspectPendingCleanupKeys:async()=>[[prior+':batch']],prepareLocalControl:async()=>identity,reservePending:async()=>{events.push('reserve')},
    resolvePending:async key=>{events.push('resolve:'+key)},transport:async()=>{events.push('execute');return {ok:true,rootIdentity:identity,
      receipt:{operationId:'new',action:'delete-fast',phase:'completed'}}}});
  api.read=async()=>structuredClone(row);api.save=async value=>{row=structuredClone(value)};
  api.assertRegistryReview=async()=>{};api.assertHumanReviewGroup=async()=>{};
  api.status=async()=>({token:prior,action:'delete',authorizationMode:'confirmed_paths',batchExecuting:oldRunning,operationId:'old',node:{kind:'local'},
    batchReceipt:{operationId:'old',action:'delete-fast',phase:'completed',exitCode:0}});
  const request={token,digest:'d',consumerRoot:root,index:0};
  await assert.rejects(api.execute(request),error=>error.code==='DELETE_RECEIPT_UNCERTAIN');
  assert.deepEqual(events,[]);
  oldRunning=false;await api.execute(request);
  assert.deepEqual(events,['resolve:'+prior+':batch','reserve','execute','resolve:'+token+':batch']);
});
