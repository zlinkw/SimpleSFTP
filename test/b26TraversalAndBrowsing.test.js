const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
function slice(start, end) { const a=source.indexOf(start), b=source.indexOf(end,a); assert.ok(a>=0 && b>a,start); return source.slice(a,b); }

test('workspace and changed uploads surface traversal failures without publishing a baseline', async () => {
  const denied = Object.assign(new Error('nested directory denied'), { code:'EACCES' });
  const dir = name => ({ name, isSymbolicLink:()=>false, isDirectory:()=>true, isFile:()=>false });
  const file = name => ({ name, isSymbolicLink:()=>false, isDirectory:()=>false, isFile:()=>true });
  let fail=true, writes=0, transfers=0;
  const fakeFs={existsSync:p=>p.endsWith('.git') && p.includes('nested'),
    readdirSync:p=>p.endsWith('denied') && fail ? (()=>{throw denied})() : p.endsWith('denied') ? [] : [file('keep'),dir('nested'),dir('denied'),dir('ignored')],
    statSync:()=>({size:3,mtimeMs:20})};
  const box={fs:fakeFs,path,Date,toPosixPath:s=>s.replace(/\\/g,'/'),isIgnoredLocalPath:p=>p==='ignored',
    getUploadBaselineMs:()=>0,confirmTransferPath:async()=>{},writeUploadState:()=>writes++,writeLocalSessionRecord:()=>{},getDeviceName:()=>'',
    readSftpConfig:()=>({...args.sftp}),transferPathConfirmationKey:()=>'fixture',
    transferTimeoutMs:()=>0,uploadProgressCancellable:()=>false,runLocalTarUpload:async()=>{transfers++;return {ok:true}},
    runUploadWithProgress:async(_options,_title,fn)=>fn({},{}),vscode:{ProgressLocation:{Window:1},window:{withProgress:async(_o,fn)=>fn({},{}),setStatusBarMessage:()=>{}}}};
  vm.createContext(box);
  box.vscode.workspace = {getConfiguration:()=>({get:()=>true})};
  vm.runInContext(slice('function assertTransferTargetUnchanged(', 'function firstNonEmpty('),box);
  vm.runInContext(slice('async function uploadChangedLocalFilesCore(', 'function createManifestUploadPlan('),box);
  const args={localPath:'fixture',sftp:{host:'worker',remotePath:'/p',ignore:[]}};
  await assert.rejects(box.uploadAllLocalToRemoteCore({...args,pathConfirmed:true}),error=>error===denied);
  await assert.rejects(box.uploadChangedLocalFilesCore(args),error=>error===denied);
  assert.equal(writes,0);assert.equal(transfers,0);
  fail=false;
  const plan=box.createWorkspaceUploadPlan(args.localPath,args.sftp);
  assert.deepEqual(Array.from(plan.files,x=>x.relativePath),['keep']);assert.equal(plan.excludedNestedGitRepos,1);
  await box.uploadAllLocalToRemoteCore({...args,pathConfirmed:true});
  await box.uploadChangedLocalFilesCore(args);
  assert.equal(transfers,2);assert.equal(writes,2);
});

test('saving rechecks the pending target, account, upload setting and ignore rules before sending', async () => {
  const saved = {host:'host-a',port:22,username:'job',remotePath:'/test-root',ignore:['private']};
  for (const phase of ['queued','confirmed','progress','disabled','ignore','capacity','observer','ignored-late','same']) {
    let target={...saved},enabled=true,confirmed=0,sent=0,writes=0;
    if(phase==='queued')target.host='host-b';
    const box={path,Date,fs:{statSync:()=>({size:12})},getDeviceName:()=>'test',readSftpConfig:()=>({...target}),
      confirmTransferPath:async()=>{confirmed++;if(phase==='confirmed')target.username='other';},
      transferPathConfirmationKey:()=> 'target-a',findChangedLocalFiles:()=>['file.txt'],transferTimeoutMs:()=>0,
      uploadProgressCancellable:()=>false,writeLocalSessionRecord:()=>{},writeUploadState:()=>writes++,
      runLocalTarUpload:async options=>{
        if(phase==='capacity')target.username='other';
        if(phase==='observer')enabled=false;
        if(phase==='ignored-late')target.ignore=['new'];
        options.assertCanStart();
        sent++;assert.equal(options.sftp.username,'job');assert.equal(options.sftp.host,'host-a');
      },
      vscode:{ProgressLocation:{Window:1},workspace:{getConfiguration:()=>({get:()=>enabled})},
        window:{withProgress:async(_o,fn)=>{
          if(phase==='progress')target.remotePath='/other';
          if(phase==='disabled')enabled=false;
          if(phase==='ignore')target.ignore=['new'];
          await fn({},{});
        },setStatusBarMessage:()=>{}}}};
    vm.createContext(box);
    vm.runInContext(slice('function assertTransferTargetUnchanged(', 'function firstNonEmpty('),box);
    vm.runInContext(slice('async function uploadChangedLocalFilesCore(', 'async function uploadAllLocalToRemote('),box);
    const result=box.uploadChangedLocalFilesCore({localPath:'fixture',sftp:{...saved}});
    if(phase==='same')await result;
    else await assert.rejects(result,/已阻止传输|本次未上传/);
    assert.equal(confirmed,phase==='queued'?0:1);
    assert.equal(sent,phase==='same'?1:0);assert.equal(writes,sent);
  }
});

test('the upload observer can finish after consent changed without launching a writer', async () => {
  let ready, stopped=0, writes=0;
  const box = {path, tarEntryPath:x=>x, hashUploadPlanChunks:()=>'', transferContext:{getStore:()=>undefined},
    currentRemoteTransferGuard:()=>({command:'unused'}), createRemoteExtractCommand:()=>'', trackTransferResource:()=>{},
    currentApiRequestContext:()=>undefined, spawn:()=>{writes++;throw Error('unexpected writer')},getSshArgs(){},shellQuote(){},
    startRemoteFileProgress:()=>({ready:new Promise(resolve=>{ready=resolve}),exited:Promise.resolve(0),stop(){stopped++}})};
  vm.createContext(box);
  vm.runInContext(slice('async function runLocalTarUploadCore(', 'function createRemoteExtractCommand('),box);
  let allowed=true;
  const result=box.runLocalTarUploadCore({localPath:'fixture',sftp:{remotePath:'/target'},
    uploadPlan:{files:[{relativePath:'x'}]},assertCanStart(){if(!allowed)throw Error('target changed')}});
  allowed=false;ready();
  await assert.rejects(result,e=>e.message==='target changed' && e.apiData?.notStarted===true);
  assert.equal(stopped,1);assert.equal(writes,0);
});

test('remote file and directory browsing returns empty and sorted entries or the original find error', async () => {
  const calls=[];let result={error:null,stdout:'',stderr:''};
  const box={Buffer,shellQuote:p=>"'"+p+"'",getSshArgs:(s,c)=>[s.alias,'-i',s.privateKeyPath,c],
    execFile:(_binary,args,_options,callback)=>{calls.push(args);const child=new EventEmitter();child.stdout=new EventEmitter();queueMicrotask(()=>callback(result.error,result.stdout,result.stderr));return child;},
    watchTransferProcess:()=>({receive:()=>{}})};
  vm.createContext(box);vm.runInContext(slice('function decodeRemoteListing(', 'async function writeWorkspace('),box);
  const target={alias:'alias',privateKeyPath:'local-key'};
  assert.deepEqual(Array.from(await box.listRemoteFiles(target,'/p')),[]);
  assert.deepEqual(Array.from(await box.listRemoteDirs(target,'/p')),[]);
  result={error:null,stdout:'a\x001\x00z\x002\x00',stderr:''};
  assert.deepEqual(Array.from(await box.listRemoteFiles(target,'/p'),x=>x.name),['a','z']);
  result={error:null,stdout:'a\x00z\x00',stderr:''};assert.deepEqual(Array.from(await box.listRemoteDirs(target,'/p')),['a','z']);
  result={error:Error('exit 1'),stdout:'',stderr:'find: permission denied'};
  await assert.rejects(box.listRemoteFiles(target,'/p'),/find: permission denied/);
  await assert.rejects(box.listRemoteDirs(target,'/p'),/find: permission denied/);
  result={error:Error('spawn denied'),stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)};
  await assert.rejects(box.listRemoteFiles(target,'/p'),/spawn denied/);
  await assert.rejects(box.listRemoteDirs(target,'/p'),/spawn denied/);
  for(const args of calls){assert.deepEqual(Array.from(args).slice(0,3),['alias','-i','local-key']);assert.doesNotMatch(args.at(-1),/2>\/dev\/null/);assert.match(args.at(-1),/-printf/);}
});
