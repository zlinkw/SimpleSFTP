const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const {AsyncLocalStorage}=require('node:async_hooks');
const {HostOperationLeaseManager}=require('../host-operation-lease');
const source=fs.readFileSync(path.join(__dirname,'../extension.js'),'utf8').replace(/\r\n/g,'\n');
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

test('remote tar consumes cancellation inherited after lease waiting before spawning',async()=>{
  let release, disposed=0, spawns=0;
  const waiting=new Promise(resolve=>{release=resolve});
  const parent={status:'running'};
  const box={createRemoteTarCommand:()=> 'command',assertBoundSshIdentity:async()=>waiting,
    currentApiRequestContext:()=>null,createTransferController:()=>({status:parent.status,dispose(){disposed++}}),
    nextTransferId:()=> 'child',spawn:()=>{spawns++;throw Error('unexpected spawn')}};
  vm.runInNewContext(slice('async function runRemoteTarExtractCore(', '\nfunction ')+'\nthis.runRemoteTarExtractCore=runRemoteTarExtractCore;',box);
  const call=box.runRemoteTarExtractCore({localPath:'C:/project',sftp:{host:'worker',sshBinding:{}},downloadScope:{}});
  parent.status='cancelled';release();
  await assert.rejects(call,/传输已取消/);assert.equal(spawns,0);assert.equal(disposed,1);
});

test('remote tar does not spawn after cancellation while ledger or lease waits',async()=>{
  for(const stage of ['ledger','lease']) for(const existing of ['zero','unknown','active']){
    let release,entered;const waiting=new Promise(resolve=>{release=resolve}),ready=new Promise(resolve=>{entered=resolve});
    const gate=async()=>{entered();await waiting},context=new AsyncLocalStorage();let spawns=0,disposed=0,resolved=0,unknownReason='';
    const parent={operationId:'op',status:'running'},row={origin:{localPath:'C:/project'},resourceLeaseKeys:[],outcomeUnknown:existing==='unknown'};
    const box={process,path,crypto,transferContext:context,transferOperationLedger:new Map([['op',row]]),
      persistTransferOperationLedger:async()=>{if(stage==='ledger'&&!box.waited){box.waited=true;await gate()}},
      hostOperationLease:{run:async(_input,work)=>work(),runPendingTransfer:async(_key,_input,work,admit)=>{if(stage==='lease')await gate();admit();return work()},resolvePendingTransfer:async()=>{resolved++}},
      settleTransferOperation:async()=>{},normalizeSshPort:(value,fallback)=>value||fallback,
      transferOperationResourceCount:()=>existing==='active'?1:0,
      markTransferOperationUnknown:(_id,reason)=>{unknownReason=reason},
      createRemoteTarCommand:()=> 'command',currentApiRequestContext:()=>null,
      createTransferController:()=>({status:parent.status,dispose(){disposed++}}),nextTransferId:()=> 'child',
      spawn:()=>{spawns++;throw Error('unexpected spawn')}};
    const helpers=slice('function fileResourceInput(', '\nfunction remoteResourceServer(')+slice('function remoteResourceServer(', 'async function withHostOperationLease(');
    vm.runInNewContext(helpers+'\n'+slice('function runRemoteTarExtract(options)', '\nfunction createRemoteTarCommand(')+'\nthis.runRemoteTarExtract=runRemoteTarExtract;',box);
    const call=context.run(parent,()=>box.runRemoteTarExtract({localPath:'C:/project',sftp:{host:'worker',port:22,remotePath:'/remote'},downloadScope:{paths:['out']}}));
    await ready;parent.status='cancelled';release();
    await assert.rejects(call,error=>error.apiData?.notStarted===true);assert.equal(spawns,0);assert.equal(disposed,1);
    assert.equal(resolved,existing==='zero'?1:0);assert.equal(row.resourceLeaseKeys.length,existing==='zero'?0:1);
    if(existing!=='zero') assert.match(unknownReason,/传输已取消/);
  }
});

test('remote tar keeps normal completion and post-spawn cancellation facts',async()=>{
  const {EventEmitter}=require('node:events');
  for(const cancel of [false,true]){
    const processes=[];let listener,disposed=0;
    const controller={status:'running',operationId:'op',onCancel(fn){listener=fn},dispose(){disposed++}};
    const box={createRemoteTarCommand:()=> 'command',currentApiRequestContext:()=>null,
      createTransferController:()=>controller,nextTransferId:()=> 'child',getSshArgs:()=>[],trackTransferResource:()=>{},
      classifySftpFailure:error=>error,clearTimeout,spawn:()=>{
        const proc=new EventEmitter();proc.stdout=new EventEmitter();proc.stderr=new EventEmitter();proc.stdin=new EventEmitter();
        proc.stdout.pipe=()=>{};proc.kill=()=>{proc.killed=true};processes.push(proc);return proc;
      }};
    vm.runInNewContext(slice('async function runRemoteTarExtractCore(', '\nfunction ')+'\nthis.runRemoteTarExtractCore=runRemoteTarExtractCore;',box);
    const call=box.runRemoteTarExtractCore({localPath:'C:/project',sftp:{host:'worker',remotePath:'/p'},downloadScope:{}});
    assert.equal(processes.length,2);
    if(cancel){listener('已取消');await assert.rejects(call,/已取消/);assert.ok(processes.every(p=>p.killed));assert.equal(disposed,0);}
    processes.forEach(p=>p.emit('close',0));
    if(!cancel) await call;
    assert.equal(disposed,1);
  }
});
