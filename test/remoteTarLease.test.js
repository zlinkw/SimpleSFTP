const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const {AsyncLocalStorage}=require('node:async_hooks');
const {HostOperationLeaseManager}=require('../host-operation-lease');
const source=fs.readFileSync(path.join(__dirname,'../extension.js'),'utf8');
const slice=(a,b)=>{const i=source.indexOf(a),j=source.indexOf(b,i);assert.ok(i>=0&&j>i);return source.slice(i,j)};

test('remote tar wrapper holds exact remote read and local write ranges in the consuming project',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sftp-tar-lease-')),leasePath=path.join(root,'lease.json');
  const reader=new HostOperationLeaseManager({leasePath,windowId:'reader',heartbeatMs:0}),writer=new HostOperationLeaseManager({leasePath,windowId:'writer',heartbeatMs:0});
  const context=new AsyncLocalStorage(),row={origin:{localPath:root},resourceLeaseKeys:[]};let input,release,started;
  const waiting=new Promise(resolve=>{release=resolve}),ready=new Promise(resolve=>{started=resolve});
  const realRun=reader.run.bind(reader);reader.run=(value,work)=>{input=value;return realRun(value,work)};
  const box={process,path,crypto,transferContext:context,transferOperationLedger:new Map([['tar-op',row]]),hostOperationLease:reader,
    persistTransferOperationLedger:async()=>{},settleTransferOperation:async()=>{},normalizeSshPort:(value,fallback)=>value||fallback,
    runRemoteTarExtractCore:async()=>{started();await waiting;return 'done'}};
  const helpers=slice('function fileResourceInput(', '\nfunction remoteResourceServer(')+slice('function remoteResourceServer(', '\n\nasync function withHostOperationLease(');
  vm.runInNewContext(helpers+'\n'+slice('function runRemoteTarExtract(options)', '\nasync function runRemoteTarExtractCore(')+'\nthis.runRemoteTarExtract=runRemoteTarExtract;',box);
  const call=context.run({operationId:'tar-op',localPath:root},()=>box.runRemoteTarExtract({localPath:root,sftp:{host:'worker',port:22,remotePath:'/remote/project'},downloadScope:{paths:['out']}}));
  await Promise.race([ready,call.then(()=>{throw Error('tar work ended before observation')})]);
  try {
    assert.equal(input.hostProjectPath,root);assert.equal(input.consumerRoot,root);
    assert.ok(input.resources.some(r=>r.server==='local'&&r.target===path.join(root,'out')&&!r.access));
    assert.ok(input.resources.some(r=>r.server==='worker:22'&&r.target==='/remote/project/out'&&r.access==='read'));
    const target=p=>({pluginId:'test',workspaceUri:'file:///project',hostProjectPath:'/remote/project',actionType:'write',resources:[{server:'worker:22',project:'/remote/project',target:p}]});
    await assert.rejects(writer.acquire(target('/remote/project/out/file')),error=>error.code==='RESOURCE_CONFLICT');
    const independent=await writer.acquire(target('/remote/project/other'));await independent.release();
  } finally { release(); }
  assert.equal(await call,'done');
});

test('remote tar core rechecks authorization and endpoint after SSH binding await before spawn',async()=>{
  let finish,changed=false,spawns=0;
  const wait=new Promise(resolve=>{finish=resolve});
  const box={createRemoteTarCommand:()=> 'command',assertBoundSshIdentity:async()=>wait,
    currentApiRequestContext:()=>({assertCurrent(){if(changed)throw Error('TARGET_CHANGED')}}),spawn:()=>{spawns++;throw Error('unexpected spawn')}};
  vm.runInNewContext(slice('async function runRemoteTarExtractCore(', '\nfunction ',)+'\nthis.runRemoteTarExtractCore=runRemoteTarExtractCore;',box);
  const call=box.runRemoteTarExtractCore({localPath:'C:/project',sftp:{sshBinding:{host:'worker'}},downloadScope:{}});
  changed=true;finish();await assert.rejects(call,/TARGET_CHANGED/);assert.equal(spawns,0);
});
