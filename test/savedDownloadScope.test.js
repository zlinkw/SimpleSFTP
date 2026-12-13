const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
const slice = (from, to) => {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw Error('source missing: ' + from);
  return source.slice(start, end);
};
const code = slice('function resolveDownloadSftp(', 'async function markHandoffReady(')
  + slice('function transferPathConfirmationKey(', 'function refreshConnectTimeoutFromConfig(')
  + slice('function normalizeSshPort(', 'function upsertAgentsFile(')
  + slice('function targetScopeKey(', 'const MAPPED_DOWNLOAD_DEFAULT_MAX_FILE_BYTES')
  + slice('function loadTargetDownloadScopes(', 'function writeTargetDownloadScope(');

function fixture(contents) {
  const state = { contents, calls: [], scope: undefined };
  const sftp = { host: 'worker-a', username: 'alice', remotePath: '/project', name: 'a' };
  const fakeFs = { existsSync: () => state.contents !== undefined, readFileSync: () => {
    if (state.contents instanceof Error) throw state.contents;
    if (state.contents === undefined) throw Object.assign(Error('missing scope file'), { code: 'ENOENT' });
    return state.contents;
  } };
  const context = { fs: fakeFs, path, TARGET_DOWNLOAD_SCOPE_STATE: 'scope.json', DEFAULT_DOWNLOAD_EXTENSIONS: ['*'],
    DEFAULT_DOWNLOAD_MAX_FILE_SIZE_MB: 1024, DEFAULT_HANDOFF_MARKER: 'marker',
    toPosixPath: value => value.replace(/\\/g, '/'), getPrimaryWorkspaceFolder: () => ({}), getWorkspaceRoot: () => '/project',
    resolveUploadSftp: () => sftp, readSftpConfig: () => sftp,
    confirmTransferPath: async ({sftp}) => { state.calls.push('confirm'); state.confirmed = sftp; state.afterConfirm?.(); },
    readRemoteHandoffMarker: async () => { state.calls.push('marker'); return null; },
    downloadRemoteToLocal: async ({ downloadScope, sftp }) => { state.calls.push('download'); state.scope = downloadScope; state.downloadTarget = sftp; },
    assertSafeScopedLocalPaths: () => state.calls.push('paths'), writeLocalSessionRecord: () => {}, writeUploadState: () => {},
    getDeviceName: () => 'fake', formatError: error => error.message,
    vscode: { workspace: { getConfiguration: () => ({ get: () => 'marker' }) }, window: { showInformationMessage: async () => {}, showErrorMessage: () => {} } },
  };
  const actual = vm.runInNewContext(code + '\n({ syncFromRemoteCore, readTargetDownloadScope })', context);
  return { state, ...actual };
}
const params = { localPath: '/project', server: { id: 'a' }, apiMode: true, requireSavedScope: true };

test('strict saved scope rejects missing, empty, corrupt and unreadable state before remote calls', async () => {
  for (const input of [undefined, '{', JSON.stringify({ a: { paths: [] } }), JSON.stringify({ a: { paths: [' '] } }), Object.assign(Error('read denied'), { code: 'EACCES' })]) {
    const f = fixture(input);
    await assert.rejects(f.syncFromRemoteCore(params), /已保存下载范围/);
    assert.deepEqual(f.state.calls, []);
  }
});

test('strict saved scope preserves selected paths, filters, size and explicit project root', async () => {
  for (const paths of [['experiments/results'], ['.']]) {
    const f = fixture(JSON.stringify({ a: { paths, extensions: ['.csv'], maxFileSizeMB: 64 } }));
    await f.syncFromRemoteCore(params);
    assert.deepEqual(f.state.calls, ['confirm', 'marker', 'download']);
    assert.deepEqual(JSON.parse(JSON.stringify(f.state.scope)), { paths, extensions: ['.csv'], maxFileSizeMB: 64 });
  }
});

test('reviewed download scope changes stop before remote observation', async () => {
  const scope={paths:['experiments/results'],extensions:['.csv'],maxFileSizeMB:64};
  const f=fixture(JSON.stringify({a:scope}));
  f.state.afterConfirm=()=>{f.state.contents=JSON.stringify({a:{...scope,paths:['other']}})};
  await assert.rejects(f.syncFromRemoteCore({...params,expectedDownloadScope:scope}),/范围发生变化/);
  assert.deepEqual(f.state.calls,['confirm']);
});

test('standalone and Worker aliases reuse only the same server, account and remote root scope', async () => {
  const selected = { host:'worker-a', username:'alice', port:22, remotePath:'/project', paths:['config.yaml'], extensions:['.yaml'], maxFileSizeMB:1 };
  const f = fixture(JSON.stringify({ 'worker-id': selected }));
  const scope = f.readTargetDownloadScope('/project', {}, { host:'WORKER-A', username:'alice', port:22, remotePath:'/project/', name:'project-name' }, true);
  assert.deepEqual(JSON.parse(JSON.stringify(scope)), { paths:['config.yaml'], extensions:['.yaml'], maxFileSizeMB:1 });
  assert.throws(() => f.readTargetDownloadScope('/project', {targetId:'worker-id'}, {host:'worker-a',username:'alice',port:22,remotePath:'/other'}, true), /不一致/);
  assert.throws(() => f.readTargetDownloadScope('/project', {}, {host:'worker-a',username:'bob',port:22,remotePath:'/project',name:'other'}, true), /已保存下载范围/);
  const conflicting = fixture(JSON.stringify({ first:selected, second:{...selected,paths:['other']} }));
  assert.throws(() => conflicting.readTargetDownloadScope('/project', {}, {host:'worker-a',username:'alice',port:22,remotePath:'/project',name:'standalone'}, true), /多个不同下载范围/);
  const legacyConflict = fixture(JSON.stringify({ 'worker-id':selected, standalone:{paths:['different']} }));
  assert.throws(() => legacyConflict.readTargetDownloadScope('/project', {targetId:'standalone'}, selected, true), /范围不一致/);
});

test('ordinary UI and API default or explicit path behavior is retained', async () => {
  for (const apiMode of [false, true]) {
    const f = fixture(undefined); await f.syncFromRemoteCore({ localPath: '/project', apiMode });
    assert.deepEqual(f.state.calls, ['confirm', 'marker', 'download']); assert.equal(f.state.scope, null);
  }
  const f = fixture(undefined); await f.syncFromRemoteCore({ localPath: '/project', apiMode: true, paths: ['results/a.csv'] });
  assert.deepEqual(f.state.calls, ['confirm', 'marker', 'paths', 'download']);
  assert.deepEqual(JSON.parse(JSON.stringify(f.state.scope)), { paths: ['results/a.csv'], extensions: ['*'], maxFileSizeMB: null, noSizeLimit: true });
});

test('download API preview and execution share the resolved project or explicit source', async () => {
  const localPath = path.resolve('fixture-project');
  const active = { id: 'a', host: 'shared-a', user: 'alice', port: 2200, remotePath: '/a' };
  const config = { host: 'project-b', username: 'bob', port: 22, remotePath: '/b' };
  const sshBinding = { alias: 'worker-c', hostname: 'worker-c.example', user: 'carol', port: 2201,
    requestedUser: 'carol', requestedPort: 2201, authentication: [] };
  const explicit = { host: 'worker-c', user: 'carol', port: 2201, remotePath: '/c', sshBinding };
  let confirmed, executed, innerConfirmed;
  const box = {
    path, process, fs: { readFileSync: () => { throw Object.assign(Error('missing'), { code: 'ENOENT' }); } }, TARGET_DOWNLOAD_SCOPE_STATE: 'scope.json',
    DEFAULT_DOWNLOAD_EXTENSIONS: ['*'], DEFAULT_DOWNLOAD_MAX_FILE_SIZE_MB: 1024, DEFAULT_HANDOFF_MARKER: 'marker',
    DEFAULT_IGNORES: [], FIXED_IGNORES: [], toPosixPath: value => value.replace(/\\/g, '/'),
    readSftpConfig: () => config, readSharedServers: () => ({ servers: [active] }), getActiveSharedServer: () => active,
    registeredTaskRoot: () => '', registeredTaskRoots: () => [], normalizeSshPort: (value, fallback) => Number(value) || fallback,
    mergeIgnorePatterns: (...groups) => groups.flat(), resolvedConnectTimeoutSeconds: () => 15,
    getPrimaryWorkspaceFolder: () => ({}), getWorkspaceRoot: () => localPath,
    resolveLocalWorkspacePath: value => value, withHostOperationLease: async (_type, _label, _root, work) => work(),
    explicitDownloadScope: params => ({ paths: params.paths }),
    requireApiConfirmation: (_params, detail) => { confirmed = detail.sftp; },
    confirmTransferPath: async ({sftp}) => { innerConfirmed = sftp; },
    readRemoteHandoffMarker: async () => null, downloadRemoteToLocal: async ({sftp}) => { executed = sftp; },
    assertSafeScopedLocalPaths: () => {}, writeLocalSessionRecord: () => {}, writeUploadState: () => {}, getDeviceName: () => 'fake',
    vscode: { workspace: { getConfiguration: () => ({ get: () => 'marker' }) }, window: { showInformationMessage: async () => {} } },
    publishLocalApiEvent: () => {},
  };
  const handlers = vm.runInNewContext(
    slice('async function syncFromRemote(options', '\nfunction boundSshIdentity(')
    + slice('function boundSshIdentity(', '\nlet sshConfigInspectionTransport')
    + slice('function resolveUploadSftp(', 'function createCodeSyncState(') + code
    + '\n({' + slice('    "sync.fromRemote":', '    "sync.downloadMappedPaths":') + '})', box);
  for (const [method, params, host, user, remotePath] of [
    ['sync.fromRemote', {}, 'project-b', 'bob', '/b'],
    ['sync.fromRemote', { server: explicit }, 'worker-c', 'carol', '/c'],
    ['sync.fromRemote', { server: explicit, projectBinding: { localRoot: localPath, remoteRoot: '/c' } }, 'worker-c', 'carol', '/c'],
    ['sync.downloadPaths', { server: { host: 'partial-c' }, paths: ['out'] }, 'partial-c', 'bob', '/b'],
  ]) {
    await handlers[method]({ localPath, ...params });
    assert.equal(executed, innerConfirmed);
    assert.equal(confirmed.host, host); assert.equal(executed.host, host);
    assert.equal(confirmed.username, user); assert.equal(executed.username, user);
    assert.equal(confirmed.remotePath, remotePath); assert.equal(executed.remotePath, remotePath);
    if (params.server?.sshBinding) assert.equal(executed.sshBinding.hostname, sshBinding.hostname);
  }
});

test('download core uses the already confirmed source without resolving it again', async () => {
  const f = fixture(undefined), target = { host: 'worker-b', username: 'bob', remotePath: '/b' };
  await f.syncFromRemoteCore({ localPath: '/project', apiMode: true }, target);
  assert.equal(f.state.confirmed, target);
  assert.equal(f.state.downloadTarget, target);
});


test('optional scope rejects corrupt state while missing and empty scopes retain defaults', async () => {
  for (const input of [undefined, '{}', JSON.stringify({ a: { paths: [] } })]) {
    const f=fixture(input); await f.syncFromRemoteCore({localPath:'/project',apiMode:true});
    assert.equal(f.state.scope,null); assert.equal(f.state.calls.at(-1),'download');
  }
  for (const input of ['{', '[]', JSON.stringify({a:{paths:'bad'}}), JSON.stringify({a:{paths:[' ']}}), Object.assign(Error('denied'),{code:'EACCES'})]) {
    const f=fixture(input); await assert.rejects(f.syncFromRemoteCore({localPath:'/project',apiMode:true}));
    assert.equal(f.state.calls.includes('download'),false);
  }
});

test('saving download scope preserves other targets and refuses invalid existing state', () => {
  const state={ contents:JSON.stringify({other:{paths:['results'],extensions:['*'],maxFileSizeMB:64}}),writes:0 };
  const fakeFs={readFileSync:()=>{if(state.contents instanceof Error)throw state.contents;return state.contents},mkdirSync:()=>{},writeFileSync:(_f,content)=>{state.writes++;state.contents=content}};
  const box={fs:fakeFs,path,TARGET_DOWNLOAD_SCOPE_STATE:'scope.json',DEFAULT_DOWNLOAD_EXTENSIONS:['*'],DEFAULT_DOWNLOAD_MAX_FILE_SIZE_MB:1024,toPosixPath:v=>v.replace(/\\/g,'/')};
  const fn=vm.runInNewContext(slice('function targetScopeKey(', 'const MAPPED_DOWNLOAD_DEFAULT_MAX_FILE_BYTES')+slice('function loadTargetDownloadScopes(', 'function relativeRemoteScopePath(')+'\nwriteTargetDownloadScope',box);
  const sftp={host:'host',remotePath:'/p'};fn('/project',{targetId:'a'},sftp,{paths:['out']});
  assert.deepEqual(JSON.parse(state.contents).other.paths,['results']);const count=state.writes;
  for(const contents of ['{',JSON.stringify({other:{paths:'bad'}}),Object.assign(Error('denied'),{code:'EACCES'})]){state.contents=contents;assert.throws(()=>fn('/project',{targetId:'a'},sftp,{paths:['out']}));assert.equal(state.writes,count)}
});

test('saving a reviewed scope keeps equivalent target aliases consistent', () => {
  const target = { host:'worker-a', username:'alice', port:22, remotePath:'/project' };
  const old = { ...target, paths:['old.yaml'], extensions:['.yaml'], maxFileSizeMB:1 };
  const state = { contents:JSON.stringify({ worker:old, project:{...old} }) };
  const fakeFs = { readFileSync:()=>state.contents, mkdirSync:()=>{}, writeFileSync:(_f,text)=>{state.contents=text;} };
  const box={fs:fakeFs,path,TARGET_DOWNLOAD_SCOPE_STATE:'scope.json',DEFAULT_DOWNLOAD_EXTENSIONS:['*'],DEFAULT_DOWNLOAD_MAX_FILE_SIZE_MB:1024,toPosixPath:v=>v.replace(/\\/g,'/')};
  const api=vm.runInNewContext(slice('function targetScopeKey(', 'const MAPPED_DOWNLOAD_DEFAULT_MAX_FILE_BYTES')+slice('function loadTargetDownloadScopes(', 'function relativeRemoteScopePath(')+'\n({readTargetDownloadScope,writeTargetDownloadScope})',box);
  api.writeTargetDownloadScope('/project',{targetId:'worker'},target,{paths:['new.yaml'],extensions:['.yaml'],maxFileSizeMB:1});
  for (const targetId of ['worker','project']) assert.deepEqual(JSON.parse(JSON.stringify(api.readTargetDownloadScope('/project',{targetId},target,true))),{paths:['new.yaml'],extensions:['.yaml'],maxFileSizeMB:1});
});
