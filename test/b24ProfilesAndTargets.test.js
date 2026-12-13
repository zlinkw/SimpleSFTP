const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
function slice(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
}
const code = [
  ['function emptySharedServers(', 'function updateServerStatusButton('],
  ['async function selectServer(', 'async function openSharedServerConfig('],
  ['function importSharedSshConfigCore(', 'function readProfilesFromSshConfig('],
  ['async function createOrOpenProject(', 'async function showCurrentTarget('],
  ['async function updateWorkspaceTarget(', 'async function maybePromptForHandoff('],
  ['async function uploadWorkspace(', 'async function uploadWorkspaceCore('],
  ['async function uploadFiles(', 'function setUploadOperationStage('],
  ['async function uploadFilesCore(', 'function resolveUploadSftp('],
  ['function sanitizeRelativeUploadPath(', 'function targetScopeKey('],
  ['function uploadFileTargets(', 'function workspaceUploadTransferScope('],
  ['function toPosixPath(', 'function toTarPath('],
  ['function requestedRemotePath(', 'function createCodeSyncState('],
  ['async function listTransferOperationState(', 'async function reconcileTransferOperation('],
  ['async function transferListSnapshot(', '/** 守卫与只读 transfers.list'],
  ['async function transferListSnapshot(', '/** 守卫与只读 transfers.list'],
  ['function createLocalApiMethods(', 'function requireApiConfirmation('],
  ['function apiTransferSftp(', 'function simpleSftpConfigSchema('],
  ['function serverIdFromLabel(', 'function publishLocalApiEvent('],
].map(([a,b]) => slice(a,b)).join('\n');
function fixture() {
  const profiles = [
    {id:'a',label:'Active',host:'active',user:'alice',remotePath:'/a',localBase:'C:/projects'},
    {id:'other',label:'w1',host:'wrong',user:'wrong',remotePath:'/wrong'},
    {id:'w1',label:'Worker',host:'worker',user:'bob',remotePath:'/b',localBase:'C:/projects'},
    {id:'off',label:'Disabled',host:'disabled',enabled:false,extra:'keep'},
  ];
  const state = { files: new Map([['servers.json',JSON.stringify({version:1,activeServerId:'a',servers:profiles,extra:'keep'})]]), writes:[], origins:[], confirmed:[], created:[] };
  const fakeFs = {readFileSync(name){ if(state.failure) throw state.failure; if(!state.files.has(name)) throw Object.assign(Error('missing'),{code:'ENOENT'}); return state.files.get(name); },
    mkdirSync(){}, writeFileSync(name,value){state.writes.push(name);state.files.set(name,value)}, renameSync(from,to){state.files.set(to,state.files.get(from))},
    existsSync:()=>true,lstatSync:()=>({isFile:()=>true}),statSync:()=>({size:7}) };
  let store;
  const box = {fs:fakeFs,path,process,Buffer, SHARED_SERVER_FILE:'servers.json',SHARED_SERVER_DIR:'shared', DEFAULT_IGNORES:[], FIXED_IGNORES:[],
    normalizeSshPort:(v,f)=>Number(v)||f, mergeIgnorePatterns:(...groups)=>groups.flat(), resolvedConnectTimeoutSeconds:()=>15,
    readSftpConfig:()=>({host:'project-c',username:'carol',port:2203,remotePath:'/c'}), getWorkspaceRoot:()=>'/project',
    vscode:{workspace:{getConfiguration:()=>({get:key=>({localBase:'C:/projects',remoteBase:'/default',sshHost:'fallback'}[key])})},window:{showQuickPick:async items=>items.find(x=>x.id==='w1'),showInformationMessage:async()=>{}}},
    requireApiConfirmation:(_p,detail)=>{state.confirmed.push(detail); if(state.cancel) throw Error('cancelled')},
    confirmTransferPath:async detail=>{state.inner=detail},withHostOperationLease:async(_a,_b,_c,fn)=>fn(),
    writeWorkspace:async detail=>{state.created.push(detail)},publishLocalApiEvent:()=>{},updateServerStatusButton:()=>{},
    readProfilesFromSshConfig:()=>[{id:'imported',host:'imported'}],
    resolveLocalWorkspacePath:value=>value, resolveUploadSftp:(_root,params)=>({host:params.server?.host||'worker',username:'bob',port:22,remotePath:'/b'}),
    transferContext:{getStore:()=>store,run:async(controller,fn)=>{store=controller;try{return await fn()}finally{store=undefined}}},
    nextTransferId:()=> 'op-1',beginTransferOperation:async(id,_i,_m,_k,_r,_s,origin)=>{state.origins.push(origin);box.transferOperationLedger.set(id,{operationId:id,operationInstanceId:'instance-1',status:'running',origin})},finishTransferOperation:async()=>{},
    loadTransferOperationLedger:()=>{},transferLedgerWrite:Promise.resolve(),activeUploadOperations:new Map(),currentTransferApiInstanceId:()=> 'api-instance',transferOperationResourceCount:()=>0,listActiveTransfers:()=>[],currentTransferBusySnapshot:()=>({}),
    workspaceUploadTransferScope:()=>undefined,fpsyncTransferScope:()=>undefined, transferRequestKey:()=>'',
    resolveUploadFilePath:value=>path.resolve(value),remoteResourceServer:()=> 'worker',crypto:require('node:crypto'),setUploadOperationStage:()=>{},
    validatedCodeTakeover:()=>({ids:[],keys:[],owners:[]}), createTransferController:()=>({dispose(){}}),
    uploadWorkspaceCore:async()=>({ok:true}),runUploadWithProgress:async(_options,_label,work)=>work(undefined,undefined),
    runLocalTarUpload:async options=>{state.fileUploads=(state.fileUploads||0)+1;state.uploadPlan=options.uploadPlan;return {}},
    filesSummary:()=>'',transferTimeoutMs:()=>1000,currentApiRequestContext:()=>undefined,READ_ONLY_SETTLEMENT_METHODS:[], API_METHOD_CAPABILITIES:{},
    cancelledTransferOperations:new Map(), transferOperationLedger:new Map(), transferCapacity:{}, apiRouteController:{run:(_c,fn)=>fn()},
    withTransferCapacity:async(_params,fn)=>fn(),
  };
  vm.createContext(box); vm.runInContext(code,box);
  return {box,state,methods:box.createLocalApiMethods()};
}
const plain = value => JSON.parse(JSON.stringify(value));

test('shared profile writes preserve disabled records and expose read failures',async()=>{
  const {box,state,methods}=fixture();
  assert.equal((await methods['servers.list']()).servers.length,4);
  await methods['servers.save']({server:{id:'off',label:'still disabled'}});
  assert.equal((await methods['servers.list']()).servers.find(x=>x.id==='off').enabled,false);
  await methods['servers.setActive']({id:'w1'}); await box.selectServer(); box.importSharedSshConfigCore();
  await methods['servers.delete']({id:'other'});
  const data=JSON.parse(state.files.get('servers.json'));
  assert.equal(data.extra,'keep');assert.equal(data.servers.find(x=>x.id==='off').extra,'keep');assert.equal(data.servers.find(x=>x.id==='off').enabled,false);
  state.files.delete('servers.json'); const empty=box.readSharedServers(); assert.equal(empty.activeServerId,'');assert.equal(empty.servers.length,0);
  for(const invalid of ['{','{}']) {state.files.set('servers.json',invalid);const n=state.writes.length;await assert.rejects(methods['servers.save']({server:{id:'new',host:'h'}}));assert.equal(state.writes.length,n);}
  state.failure=Object.assign(Error('read denied'),{code:'EACCES'});await assert.rejects(methods['servers.delete']({id:'off'}),/read denied/);
});

test('exact shared server IDs win over names and preserve name compatibility',()=>{
 const {box}=fixture();
 assert.equal(box.sharedServerForOptions({server:{id:'w1'}},{id:'w1'}).host,'worker');
 assert.equal(box.sharedServerForOptions({targetId:'w1-workspace'},{}).host,'worker');
 assert.equal(box.sharedServerForOptions({server:'Active'},{}).host,'active');
 assert.equal(box.sharedServerForOptions({id:'missing'},{}).id,undefined);
});

test('project creation and target updates preview the same resolved target as execution',async()=>{
 const {state,methods}=fixture();
 const created=await methods['project.create']({server:{id:'w1',host:'worker',user:'bob'},remotePath:'/b/new',localPath:'C:/projects/new'});
 const preview=state.confirmed.at(-1), written=state.created.at(-1);
 assert.deepEqual([preview.sftp.host,preview.sftp.username,preview.sftp.port,preview.sftp.remotePath,preview.localPath],['worker','bob',22,'/b/new','C:/projects/new']);
 assert.deepEqual([written.sftp.host,written.sftp.username,written.sftp.port,written.remotePath,written.localPath],[preview.sftp.host,preview.sftp.username,preview.sftp.port,preview.sftp.remotePath,preview.localPath]);
 assert.equal(created.host,'worker');assert.equal(state.inner.sftp.host,'worker');
 const beforeConflict=state.created.length, writesBeforeConflict=state.writes.length;
 await assert.rejects(methods['project.create']({server:{id:'w1',host:'worker',user:'bob',remotePath:'/b'},remotePath:'/b/new',localPath:'C:/projects/conflict'}),/远端目标冲突/);
 assert.equal(state.created.length,beforeConflict);assert.equal(state.writes.length,writesBeforeConflict);
 await methods['project.create']({remotePath:'/a/new',localPath:'C:/projects/default'});assert.equal(state.created.at(-1).sftp.host,'active');
 const result=await methods['target.update']({localPath:'/project',patch:{remotePath:'/new'}});
 const saved=JSON.parse(state.files.get(path.join('/project','.vscode','sftp.json')));
 const updatePreview=state.confirmed.at(-1);
 assert.equal(result.host,'project-c');assert.deepEqual([updatePreview.sftp.host,updatePreview.sftp.username,updatePreview.sftp.port,updatePreview.sftp.remotePath,updatePreview.localPath],['project-c','carol',2203,'/new','/project']);
 assert.deepEqual([saved.host,saved.username,saved.port,saved.remotePath],[updatePreview.sftp.host,updatePreview.sftp.username,updatePreview.sftp.port,updatePreview.sftp.remotePath]);
 state.cancel=true;const n=state.writes.length, createdCount=state.created.length;await assert.rejects(methods['target.update']({localPath:'/project',patch:{host:'other'}}),/cancelled/);assert.equal(state.writes.length,n);
 await assert.rejects(methods['project.create']({server:{id:'w1',host:'worker'},remotePath:'/b/cancel',localPath:'C:/projects/cancel'}),/cancelled/);assert.equal(state.created.length,createdCount);
});

test('workspace upload records the existing server ID in API and direct operation origins',async()=>{
 const {box,state,methods}=fixture();
 await methods['upload.workspace']({localPath:'/project',server:{id:'w1',host:'worker',remotePath:'/b'},_codeSyncOrigin:'simpleexperiment'});
 assert.equal(state.origins.at(-1).id,'w1');assert.equal(state.origins.at(-1).targetId,'w1');assert.equal(state.origins.at(-1).username,'bob');
 const listed=await methods['transfers.list']();assert.equal(listed.operations[0].origin.id,'w1');assert.equal(listed.operations[0].operationInstanceId,'instance-1');
 await box.uploadWorkspace({localPath:'/project',server:{id:'w2',host:'worker',remotePath:'/b'},apiMode:true});
 assert.equal(state.origins.at(-1).id,'w2');assert.equal(state.origins.at(-1).targetId,'w2');
 await box.uploadWorkspace({localPath:'/project',targetId:'legacy-label',apiMode:true});assert.equal(state.origins.at(-1).id,undefined);assert.equal(state.origins.at(-1).targetId,'legacy-label');
 await box.uploadWorkspace({localPath:'/project',apiMode:true});assert.equal(state.origins.at(-1).id,undefined);
});

test('file uploads reject duplicate destinations before starting and retain direct Worker identity',async()=>{
 const {box,state,methods}=fixture(), root=path.resolve('/project');
 const server={id:'w2',host:'worker',username:'bob',remotePath:'/b'};
 const a=path.join(root,'a','model.pt'),b=path.join(root,'b','model.pt');
 const request={localPath:root,server,files:[a,b]};
 await assert.rejects(methods['upload.files'](request),error=>/上传目标冲突/.test(error.message)&&error.message.includes('model.pt')&&error.message.includes(a)&&error.message.includes(b));
 assert.equal(state.origins.length,0);assert.equal(state.fileUploads||0,0);
 await assert.rejects(box.uploadFiles({...request,apiMode:true,files:[{localPath:a,remoteName:'out/model.pt'},{localPath:b,relativePath:'out/model.pt'}]}),/上传目标冲突/);
 await assert.rejects(box.uploadFiles({...request,apiMode:true,files:[{localPath:a,remoteName:'runtime_manifest.json'}],manifest:{version:1}}),/上传目标冲突/);
 assert.equal(state.origins.length,0);assert.equal(state.fileUploads||0,0);
 const good={...request,apiMode:true,files:[{localPath:a,remoteName:'out/model.pt'},{localPath:b,remoteName:'out/Model.pt'}]};
 await box.uploadFiles(good); assert.equal(state.fileUploads,1);assert.equal(state.origins.at(-1).id,'w2');
 assert.deepEqual(plain(state.uploadPlan.files.map(row=>row.relativePath)),['out/model.pt','out/Model.pt']);
 const listed=await methods['transfers.list']();assert.equal(listed.operations[0].origin.id,'w2');
 await box.uploadFiles({...good,server:{host:'worker',username:'bob',remotePath:'/b'}});assert.equal(state.origins.at(-1).id,undefined);
 await methods['upload.files'](good);assert.equal(state.fileUploads,3);assert.equal(state.origins.at(-1).targets[0].id,'w2');
 assert.equal(state.origins.at(-1).resolvedUploadTarget,true);
 assert.equal(state.origins.at(-1).targets[0].username,'bob');
 assert.equal(state.origins.at(-1).targets[0].port,22);
});
