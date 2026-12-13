const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');

test('bound SSH preserves the requested argv and verifies its authentication', async () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('function parsedSshConfiguration(');
  const last = source.indexOf('\n}', source.indexOf('async function assertBoundSshIdentity(', first)) + 2;
  assert.ok(first >= 0 && last > first);
  const calls = [];
  let altered = false;
  const sandbox = { crypto, process: { env: {} }, sshConfigInspectionTransport: async args => {
    calls.push(Array.from(args));
    return `hostname host.example\nuser alice\nport 2222\nidentityfile ${altered ? '/changed' : '/key'}\n`;
  } };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(first, last) + '\nthis.check=assertBoundSshIdentity;', sandbox);
  const binding = { alias: 'alias', requestedUser: '', requestedPort: 22, hostname: 'host.example', user: 'alice', port: 2222,
    authentication: [['identityfile', crypto.createHash('sha256').update('/key').digest('hex')]] };
  await sandbox.check(binding);
  assert.deepEqual(calls, [['-G', '--', 'alias']]);
  altered = true;
  await assert.rejects(sandbox.check(binding), /SSH_BINDING_CHANGED/);
});

test('staging conflicts keep the requested Worker identity and recheck the original SSH binding before reading slots', async () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const extract = name => {
    const start = source.search(new RegExp('^(?:async )?function ' + name + '[(]', 'm'));
    const end = source.indexOf('\n}', start) + 2;
    assert.ok(start >= 0 && end > start, name);
    return source.slice(start, end);
  };
  const program = ['normalizeSshPort', 'boundSshIdentity', 'parsedSshConfiguration', 'assertBoundSshIdentity',
    'directSyncTarget', 'directSyncRelativePath', 'transferScope64', 'stagedScope', 'stagedLogicalKey',
    'stagedSlotStageBlock', 'stagedSlotStaleReport', 'attachStagedStageBlock', 'syncServerToServerFpsyncCore'].map(extract).join('\n');
  const target = (id, host) => ({ id, host, user: 'alice', port: 2222, remotePath: '/project', projectBoundTarget: true,
    taskObservationRoot: '/project', sshBinding: { alias: host, requestedUser: 'alice', requestedPort: 2222,
      hostname: host + '.example', user: 'alice', port: 2222, authentication: [] } });
  const file = 'work_dirs/p/result.txt', digest = 'a'.repeat(64);
  for (const mode of ['bound', 'changed', 'unnamed']) {
    const destination = target(mode === 'unnamed' ? undefined : 'worker-b', 'transfer-alias');
    const checks = [], probes = [];
    let blocked = false;
    const sandbox = { Buffer, crypto, path: require('node:path'), process: { env: {} },
      requestedTransferCompression: () => 'none', selectTransferCompression: async () => ({ compression: 'none' }),
      registeredTaskRoots: () => [], fileResourceInput: () => ({}), remoteResourceServer: t => t.host,
      withFileResourceLeases: (_inputs, work) => work(), transferTimeoutMs: () => 1000, transferContext: { getStore: () => undefined },
      partitionTransferPaths: paths => [paths], FPSYNC_PARALLEL_STREAMS: 2, FPSYNC_MAX_BATCH_BYTES: 512 * 1024 * 1024,
      stagedSlotExpirySettings: () => ({ enabled: false, expiryMs: 86400000 }), currentApiRequestContext: () => undefined,
      inspectRemoteBatchFiles: async t => ({ files: t.host === 'source-alias' ? { [file]: { sha256: digest, size: 1 } } : {} }),
      sshConfigInspectionTransport: async args => {
        const alias = args.at(-1).split('@').pop();
        checks.push(alias);
        const hostname = blocked && mode === 'changed' ? 'replacement.example' : alias + '.example';
        return 'hostname ' + hostname + '\nuser alice\nport 2222\n';
      },
      transferPartitionedTar: async () => {
        blocked = true;
        throw Object.assign(Error('TRANSFER_STAGE_PENDING: retained'), { stagingLane: 1 });
      },
      stagedSlotStaleReportCommand: (_t, identity, generation) => ({ identity, generation }),
      runRemoteBatchSsh: async (t, command) => {
        probes.push({ target: t, command });
        const leaving = { path: 'simple_cluster/.simple-sftp-staging/d-' + command.identity.slice(0, 24) + '/0',
          identity: command.identity, generation: 'b'.repeat(64), status: 'committed', locked: false };
        return JSON.stringify({ stale: [leaving], slots: [leaving], held: [] });
      } };
    const run = vm.runInNewContext(program + '\nsyncServerToServerFpsyncCore', sandbox);
    await assert.rejects(run({ apiMode: true, source: target('worker-a', 'source-alias'), destination,
      confirm: true, pathConfirmed: true, expectedSourceHashes: { [file]: digest }, relativePaths: [file],
      retentionKey: 'fixture', generation: 'c'.repeat(64) }, { report() {} }), error => {
      assert.match(error.message, /^TRANSFER_STAGE_PENDING: retained/);
      assert.deepEqual(checks, ['source-alias', 'transfer-alias', 'transfer-alias']);
      if (mode === 'changed') {
        assert.equal(error.stageBlock, undefined);
        assert.equal(probes.length, 0);
      } else {
        assert.equal(probes.length, 1);
        assert.equal(probes[0].target.projectBoundTarget, true);
        assert.deepEqual(JSON.parse(JSON.stringify(probes[0].target.sshBinding)), destination.sshBinding);
        const block = error.apiData.stageBlock;
        assert.equal(block.destination.id, destination.id || '');
        assert.equal(block.destination.host, 'transfer-alias');
        assert.equal(block.destination.sshBinding, undefined);
        assert.equal(block.lane, 1);
        assert.equal(block.releaseCandidate, mode === 'bound');
        assert.equal(probes[0].command.identity, block.identity);
        assert.equal(probes[0].command.generation, block.incomingGeneration);
      }
      return true;
    });
  }
});

test('project-bound upload retains the observed task socket', () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('function resolveProjectBoundUpload('), last = source.indexOf('\n}', first) + 2;
  assert.ok(first >= 0 && last > first);
  const path = require('node:path');
  const sandbox = { path, process, firstNonEmpty: (...values) => values.find(Boolean) || '',
    requestedRemotePath: options => options.server.remotePath, boundSshIdentity: binding => binding,
    resolvedConnectTimeoutSeconds: () => 5, mergeIgnorePatterns: () => [], DEFAULT_IGNORES: [], FIXED_IGNORES: [],
    registeredTaskRoots: () => [] };
  const resolve = vm.runInNewContext(source.slice(first, last) + '\nresolveProjectBoundUpload', sandbox);
  const localRoot = path.resolve('branch'), server = { host: 'worker', user: 'alice', port: 22, remotePath: '/branch',
    sshBinding: {}, taskObservationSocket: '/tmp/tmux-1/custom' };
  const target = resolve(localRoot, { server, projectBinding: { localRoot, remoteRoot: '/branch' } });
  assert.equal(target.taskObservationSocket, server.taskObservationSocket);
});

test('project-bound transfer identity accepts the actual localBase upload root and rejects another project', () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const path = require('node:path');
  const extract = name => { const start = source.indexOf(`function ${name}(`); assert.ok(start >= 0); return source.slice(start, source.indexOf('\n}', start) + 2); };
  const box = { path, process, crypto, firstNonEmpty: (...values) => values.find(Boolean) || '',
    requestedRemotePath: options => options.server.remotePath, boundSshIdentity: binding => binding,
    resolvedConnectTimeoutSeconds: () => 5, mergeIgnorePatterns: () => [], DEFAULT_IGNORES: [], FIXED_IGNORES: [], registeredTaskRoots: () => [] };
  vm.createContext(box);
  vm.runInContext(extract('resolveProjectBoundUpload') + '\n' + extract('transferRequestKey'), box);
  const localRoot = path.resolve('runtime'), other = path.resolve('another-project');
  const options = { server: { host: 'worker', user: 'alice', port: 22, remotePath: '/project/agent', sshBinding: {} },
    projectBinding: { localRoot, remoteRoot: '/project/agent' }, files: [{ localPath: path.join(localRoot, 'cluster_agent.py') }] };
  const canonical = box.transferRequestKey('upload.files', { ...options, localPath: localRoot });
  assert.equal(box.transferRequestKey('upload.files', { ...options, localBase: localRoot }), canonical);
  assert.equal(box.transferRequestKey('upload.files', { ...options, localBase: localRoot, localPath: other }), canonical);
  assert.throws(() => box.transferRequestKey('upload.files', { ...options, localBase: other, localPath: localRoot }), /PROJECT_BINDING_INVALID/);
  assert.throws(() => box.transferRequestKey('upload.files', options), /PROJECT_BINDING_INVALID/);
  assert.throws(() => box.transferRequestKey('upload.files', { ...options, localBase: localRoot,
    projectBinding: { localRoot, remoteRoot: '/another-project' } }), /PROJECT_BINDING_INVALID/);
});

test('confirmed bound single-file stream uses the declared byte count', () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('function normalizeMappedDownloadEntries('), last = source.indexOf('\n}', first) + 2;
  assert.ok(first >= 0 && last > first);
  const sandbox = { process, MAPPED_DOWNLOAD_MAX_ENTRIES: 256, mappedDownloadMaxFileBytes: () => 128,
    mappedDownloadMaxBatchBytes: () => 128, normalizeMappedRelativePath: value => value,
    rejectMappedDownloadKind: () => {}, requestedTransferCompression: () => 'auto', transferCompression: () => 'none' };
  const normalize = vm.runInNewContext(source.slice(first, last) + '\nnormalizeMappedDownloadEntries', sandbox);
  const entry = { remotePath: 'out/file', localRelativePath: 'out/file', bytes: 3, sha256: 'a'.repeat(64) };
  const request = { projectBinding: { localRoot: 'branch', remoteRoot: '/branch' },
    server: { projectBoundTarget: true, sshBinding: {} }, kind: 'files', confirm: true, pathConfirmed: true, entries: [entry] };
  const plan = normalize(request);
  assert.equal(plan.maxFileBytes, 3); assert.equal(plan.maxBatchBytes, 3); assert.equal(plan.entries[0].bytes, 3);
  assert.equal(normalize({ ...request, confirm: false }).maxBatchBytes, 128);
  assert.equal(normalize({ ...request, memoryOnly: true }).maxBatchBytes, 128);
});

test('mapped stream rejects a changed declared size before writing', async () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('async function extractMappedTarStream('), last = source.indexOf('\n}', first) + 2;
  assert.ok(first >= 0 && last > first);
  const sandbox = { path: require('node:path'), MAPPED_DOWNLOAD_DEFAULT_MAX_BATCH_BYTES: 128, MAPPED_TAR_BLOCK: 512,
    createTarByteReader: () => ({ take: async () => Buffer.from([1]) }), parseMappedTarHeader: () => ({ name: 'out/file', typeflag: '0', size: 4 }),
    cleanupMappedStagingFiles: (_root, residuals) => { assert.equal(residuals.length, 0); return []; },
    fs: { mkdirSync: () => assert.fail('size mismatch must precede local writes') } };
  const extract = vm.runInNewContext(source.slice(first, last) + '\nextractMappedTarStream', sandbox);
  await assert.rejects(extract({ stream: {}, byArchiveName: new Map([['out/file', { bytes: 3 }]]),
    localPath: '.', maxFileBytes: 10, maxBatchBytes: 10 }), /tar 条目未通过映射校验/);
});

test('branch inventory uses the frozen SSH alias and authentication', async () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('async function cleanupFileTransport('), last = source.indexOf('\n}', first) + 2;
  assert.ok(first >= 0 && last > first);
  const path = require('node:path'), binding = { alias: 'branch-alias', user: 'alice', port: 2222 };
  let observed, installs = 0, readOptions;
  const sandbox = { fs: { readFileSync: () => 'fixture' }, path, Buffer, __dirname: '.',
    directSyncTarget: value => { observed = value; return value; },
    assertBoundSshIdentity: async () => {},
    runtimePrepareRequest: () => ({ sha256: 'hash', programRelativePath: 'program', request: {} }),
    remoteRuntimeIdentities: new Map(), remoteRuntimePrograms: new Set(),
    remoteRuntimeCommand: () => 'fixture', shellQuote: value => value,
    ensureRemoteRuntimeProgram: async () => { installs++; }, runRemoteBatchSsh: async (...args) => { readOptions = args[4]; return '{}'; },
    cleanupFail: code => { throw Error(code); } };
  const read = vm.runInNewContext(source.slice(first, last) + '\ncleanupFileTransport', sandbox);
  await read({ node: { kind: 'remote', root: '/branch', host: 'branch-alias', user: 'alice', port: 2222, sshBinding: binding }, action: 'inventory' });
  assert.equal(observed.sshBinding, binding);
  assert.equal(observed.projectBoundTarget, true);
  assert.equal(installs, 0);
  assert.equal(readOptions.remoteMutation, false);
});

test('local private key reaches both SSH endpoints without entering remote commands', async () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const a=source.indexOf('function getSshTarget('),b=source.indexOf('function upsertAgentsFile(',a);
  const getArgs=vm.runInNewContext(source.slice(a,b)+'\ngetSshArgs',{defaultConnectTimeoutSeconds:5});
  const binding={alias:'alias',requestedUser:'',requestedPort:22};
  const args=getArgs({host:'alias',username:'alice',privateKeyPath:'C:/keys/local key',sshBinding:binding},'echo ok');
  assert.deepEqual(Array.from(args).slice(0,2),['-i','C:/keys/local key']);
  assert.equal(args.at(-2),'alias');assert.equal(args.at(-1),'echo ok');
  assert.equal(getArgs({host:'alias',username:'alice'},'true').includes('-i'),false);
  const relayStart=source.indexOf('function requiresHostRelay('), relayEnd=source.indexOf('async function transferChunkedServerFile(',relayStart);
  const requiresHostRelay=vm.runInNewContext(source.slice(relayStart,relayEnd)+'\nrequiresHostRelay',{DISABLE_REMOTE_HASH_CACHE:false});
  const start=source.indexOf('async function transferPartitionedTarCore('),end=source.indexOf('function fpsyncProgressTitle(',start);
  const calls=[];
  const sandbox={require,Promise,Math,Number,Buffer,requiresHostRelay,FPSYNC_PARALLEL_STREAMS:2,FPSYNC_MAX_BATCH_BYTES:512*1024*1024,
    partitionTransferPaths:paths=>[paths],relayTarFilesCore:async(from,to,paths)=>calls.push({from,to,paths}),
    currentRemoteTransferGuard:()=>{throw Error('direct remote command must not be built')}};
  vm.createContext(sandbox);vm.runInContext(source.slice(start,end)+'\nthis.run=transferPartitionedTarCore;',sandbox);
  for(const side of ['source','destination']){
    const from={host:'a',remotePath:'/p'},to={host:'b',remotePath:'/p'};
    (side==='source'?from:to).privateKeyPath='C:/keys/local key';
    await sandbox.run(from,to,['out/a'],0,undefined,{});
  }
  assert.equal(calls.length,2);assert.equal(calls[0].from.privateKeyPath,'C:/keys/local key');assert.equal(calls[1].to.privateKeyPath,'C:/keys/local key');
  const c=source.indexOf('async function transferChunkedServerFile('),d=source.indexOf('async function transferPartitionedTar(',c),chunkCalls=[];
  const chunkBox={Number,JSON,Buffer,requiresHostRelay,transferContext:{getStore:()=>undefined},remoteTransferOutcomeUnknown:()=>false,
    stagedLogicalKey:()=> 'id',directSyncRelativePath:v=>v,transferScope64:v=>v,chunkTransferCommand:(_target,request)=>request.mode,
    currentRemoteTransferGuard:()=>({command:'status',header:Buffer.alloc(0)}),runRemoteBatchSsh:async()=>JSON.stringify({offset:0,chunkBytes:8*1024*1024}),
    compressionStreamCommand:()=>'',shellQuote:v=>v,relayTarFilesCore:async(from,to,_paths,_timeout,options)=>chunkCalls.push({from,to,options})};
  vm.createContext(chunkBox);vm.runInContext(source.slice(c,d)+'\nthis.run=transferChunkedServerFile;',chunkBox);
  for(const side of ['source','destination']){
    const from={host:'a',remotePath:'/p'},to={host:'b',remotePath:'/p'};(side==='source'?from:to).privateKeyPath='C:/keys/local key';
    await chunkBox.run(from,to,'out/a',0,{expectedFiles:{'out/a':{size:1,sha256:'a'.repeat(64)}},compression:'none'});
  }
  assert.equal(chunkCalls.length,2);assert.ok(chunkCalls.every(call=>!call.options.sourceCommand.includes('C:/keys/')));
});

test('private key survives original transfer recovery parameters', () => {
  const { retryIdentity,clientRequestKey,simpleExperimentRequestKey }=require('../transfer-settlement');
  const original={source:{id:'w1',host:'worker',privateKeyPath:'C:/keys/a'},destination:{id:'w2',host:'other',privateKeyPath:'C:/keys/b'}};
  const recovered=retryIdentity(original);
  assert.equal(recovered.source.privateKeyPath,original.source.privateKeyPath);assert.equal(recovered.destination.privateKeyPath,original.destination.privateKeyPath);
  for(const key of [clientRequestKey,simpleExperimentRequestKey]){
    assert.equal(key('sync.serverToServerFpsync',original),key('sync.serverToServerFpsync',recovered));
    assert.notEqual(key('sync.serverToServerFpsync',original),key('sync.serverToServerFpsync',{...original,source:{...original.source,privateKeyPath:'C:/keys/other'}}));
  }
  const withoutKey=retryIdentity({source:{id:'w1',host:'worker'}});
  assert.deepEqual(withoutKey,{localPath:'',remotePath:'',targetId:'',host:'',server:undefined,sftp:undefined,source:{id:'w1',host:'worker'},destination:undefined,target:undefined});
});

test('configured local key is retained by profile, target resolution and SSH argv', async () => {
 const source=fs.readFileSync(require.resolve('../extension.js'),'utf8');
 const get=(a,b)=>source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)));
 const profile={id:'w',host:'worker',user:'alice',port:22,remotePath:'/p',privateKeyPath:'C:/keys/local key'};
 const files=new Map();const fakeFs={mkdirSync:()=>{},writeFileSync:(name,value)=>files.set(name,value),existsSync:name=>files.has(name),readFileSync:name=>files.get(name)};
 const box={fs:fakeFs,path:require('node:path'),process,DEFAULT_IGNORES:[],FIXED_IGNORES:[],defaultConnectTimeoutSeconds:5,
  readSharedServers:()=>({servers:[profile]}),getActiveSharedServer:()=>profile,
  registeredTaskRoot:()=>'',registeredTaskRoots:()=>[],mergeIgnorePatterns:()=>[],resolvedConnectTimeoutSeconds:()=>5};
 const code=get('function resolveUploadSftp(', 'function createCodeSyncState(')+get('function apiTransferSftp(', 'function simpleSftpConfigSchema(')+get('function getSshTarget(', 'function upsertAgentsFile(')+get('async function writeWorkspace(', 'function getPrimaryWorkspaceFolder(')+get('function readSftpConfig(', 'function patternMatchesPath(');
 vm.createContext(box);vm.runInContext(code,box);
 assert.equal(box.publicServerRecord(profile).privateKeyPath,profile.privateKeyPath);
 for(const target of [box.resolveUploadSftp('/local',{server:{id:'w'}}),box.apiTransferSftp({server:{id:'w'}})]){
  assert.equal(target.privateKeyPath,profile.privateKeyPath);assert.deepEqual(Array.from(box.getSshArgs(target,'observe')).slice(0,2),['-i',profile.privateKeyPath]);
 }
 await box.writeWorkspace({localPath:'/local',projectName:'p',remotePath:'/p',sftp:profile,writeAgentsFile:false});
 const saved=JSON.parse(files.get(require('node:path').join('/local','.vscode','sftp.json')));assert.equal(saved.privateKeyPath,profile.privateKeyPath);
 const workspaceTarget=box.resolveUploadSftp('/local',{});assert.equal(box.readSftpConfig('/local').privateKeyPath,profile.privateKeyPath);
 assert.deepEqual(Array.from(box.getSshArgs(workspaceTarget,'observe')).slice(0,2),['-i',profile.privateKeyPath]);
 await box.writeWorkspace({localPath:'/plain',projectName:'p',remotePath:'/p',sftp:{host:'worker'},writeAgentsFile:false});
 assert.equal(Object.hasOwn(JSON.parse(files.get(require('node:path').join('/plain','.vscode','sftp.json'))),'privateKeyPath'),false);
});

test('remote file statistics retain case distinct paths', async () => {
 const source=fs.readFileSync(require.resolve('../extension.js'),'utf8');
 const start=source.indexOf('async function projectFileStats('),end=source.indexOf('function projectInventoryScript(',start);let command;
 const box={directSyncTarget:x=>x,directSyncRelativePath:x=>x,projectTreePathAllowed:()=>true,shellQuote:x=>String(x),transferTimeoutMs:()=>0,
  runSsh:async(_target,cmd)=>{command=cmd;return JSON.stringify({files:{'A.txt':{size:1},'a.txt':{size:2}},missing:[]})}};
 const run=vm.runInNewContext(source.slice(start,end)+'\nprojectFileStats',box);
 const result=await run({source:{host:'worker',remotePath:'/p'},paths:['A.txt','a.txt','A.txt']});
 assert.ok(command.includes('["A.txt","a.txt"]'));assert.deepEqual(Object.keys(result.files),['A.txt','a.txt']);
});
