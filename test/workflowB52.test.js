const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
function slice(a,b) { const i=source.indexOf(a), j=source.indexOf(b,i); assert.ok(i>=0 && j>i,a); return source.slice(i,j); }

test('config.set returns the effective value from a fresh VS Code configuration snapshot', async () => {
  let current = true, event;
  const box = { SIMPLE_SFTP_CONFIG_KEYS: new Set(['simpleSftp.test']), API_CONFIG_NAMESPACE: 'simpleSftp',
    simpleSftpConfigSuffix: () => 'test', validateSimpleSftpConfigValue: () => {}, requireApiConfirmation: () => {},
    simpleSftpConfigValue: config => config.get(), publishLocalApiEvent: (_type, payload) => { event = payload; },
    vscode: { ConfigurationTarget: { Global: 1 }, workspace: { getConfiguration: () => {
      const snapshot = current; return { get: () => snapshot, update: async (_key, value) => { current = value; } };
    } } } };
  const method = slice('    "config.set": async ', '    "config.reset": async ').trim().replace(/,\s*$/, '');
  const set = vm.runInNewContext(`({${method}})["config.set"]`, box);
  const result = await set({ key: 'simpleSftp.test', value: false });
  assert.equal(result.value, false); assert.equal(event.value, false);
});

test('the upload command selects files in the chosen workspace and preserves cancellation', async () => {
  const folder = { uri: { toString: () => 'workspace' } }, file = { folder }, outside = { folder: { uri: { toString: () => 'other' } } };
  let selection = [file], uploaded, picker;
  const box = { resolveLocalWorkspacePath: () => 'project', getWorkspaceRoot: () => 'project',
    vscode: { workspace: { workspaceFolders: [folder], getWorkspaceFolder: item => item.folder },
      window: { showOpenDialog: async options => { picker = options; return selection; } } },
    uploadFiles: async options => ({ options }), uploadExplorerSelection: async (uri, uris) => { uploaded = { uri, uris }; return { ok: true }; } };
  vm.createContext(box); vm.runInContext(slice('async function uploadFilesFromCommand(', 'function projectUploadServer('), box);
  assert.equal((await box.uploadFilesFromCommand({})).ok, true); assert.equal(uploaded.uri, file);
  assert.equal(picker.defaultUri, folder.uri); assert.equal(picker.canSelectMany, true); assert.equal(picker.canSelectFolders, false);
  uploaded = undefined; selection = undefined; assert.equal((await box.uploadFilesFromCommand({})).cancelled, true); assert.equal(uploaded, undefined);
  selection = [outside]; await assert.rejects(box.uploadFilesFromCommand({}), /所选工作区/);
  const explicit = { files: ['provided'] }; assert.equal((await box.uploadFilesFromCommand(explicit)).options, explicit);
});

test('Explorer uploads preserve the selected project and relative destinations', async () => {
  const a={uri:{toString:()=> 'a'}}, b={uri:{toString:()=> 'b'}};
  const x={root:b,host:'D:\\projects\\b\\sub\\x.txt'}, y={root:b,host:'D:\\projects\\b\\other\\y.txt'};
  let target={host:'server-b',remotePath:'/project-b/'}, uploaded, prompt, mutate=false, cancel=false, confirmations=0;
  const box={path:path.win32, Buffer, fs:{existsSync:()=>true,lstatSync:()=>({isFile:()=>true}),statSync:()=>({size:4})},
    vscode:{workspace:{getWorkspaceFolder:uri=>uri.root},window:{showErrorMessage:message=>{box.error=message;}}},
    workspaceHostPathForUri:uri=>uri.host,getWorkspaceRoot:()=> 'D:\\projects\\b',readSftpConfig:()=>target,
    sanitizeRelativeUploadPath:v=>v,toPosixPath:v=>v.replace(/\\/g,'/'),assertWorkspaceStillOpen:()=>{},
    normalizeSshPort:(value,fallback)=>Number(value)||fallback,sharedServerForOptions:()=>({host:'wrong',sshPort:2222,remotePath:'/wrong'}),
    firstNonEmpty:(...v)=>v.find(Boolean)||'',requestedRemotePath:options=>String(options.server?.remotePath||'').replace(/\/+$/,''),
    registeredTaskRoot:()=>'/observed',registeredTaskRoots:()=>['/observed'],mergeIgnorePatterns:()=>[],DEFAULT_IGNORES:[],FIXED_IGNORES:[],
    resolvedConnectTimeoutSeconds:()=>30,resolveLocalWorkspacePath:value=>value,resolveUploadFilePath:value=>value,
    transferContext:{getStore:()=>undefined},setUploadOperationStage:()=>{},transferTimeoutMs:()=>1000,
    confirmTransferPath:async details=>{confirmations++;prompt=details;if(cancel)throw Error('用户取消');if(mutate)target={host:'other',remotePath:'/different'};},
    runUploadWithProgress:async (_o,_title,run)=>run(),runLocalTarUpload:async details=>{uploaded=details;return {};},formatError:e=>e.message};
  vm.createContext(box);
  vm.runInContext(slice('async function uploadExplorerSelection(', 'async function uploadFiles('),box);
  vm.runInContext(slice('async function uploadFilesCore(', 'function resolveProjectBoundUpload('),box);
  vm.runInContext(slice('function assertTransferTargetUnchanged(', 'function firstNonEmpty('),box);
  vm.runInContext(slice('function uploadFileTargets(', 'function uploadFilesTransferScope('),box);
  box.uploadFiles=options=>box.uploadFilesCore(options);
  assert.equal((await box.uploadExplorerSelection(x,[x,y])).ok,true);
  assert.deepEqual(JSON.parse(JSON.stringify(uploaded.uploadPlan.files.map(f=>f.relativePath))),['sub/x.txt','other/y.txt']);
  assert.match(prompt.detail,/sub\/x\.txt → \/project-b\/sub\/x\.txt/);assert.equal(uploaded.localPath,'D:\\projects\\b');
  assert.equal(confirmations,1);assert.equal(prompt.options.requireTargetPreview,true);
  assert.equal(uploaded.sftp.host,'server-b');assert.equal(uploaded.sftp.port,22);assert.equal(uploaded.sftp.remotePath,'/project-b');
  uploaded=undefined;cancel=true;await box.uploadExplorerSelection(x,[x,y]);assert.equal(uploaded,undefined);cancel=false;
  uploaded=undefined;mutate=true;await box.uploadExplorerSelection(x,[x,y]);assert.equal(uploaded,undefined);assert.match(box.error,/目标在确认后发生变化/);
  await box.uploadExplorerSelection(x,[x,{root:a,host:'C:\\a\\z.txt'}]);assert.match(box.error,/同一工作区/);
  const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,'../package.json'),'utf8'));
  assert.ok(manifest.contributes.menus['explorer/context'].some(item=>item.command==='simpleSftp.uploadExplorerSelection'));
});

test('one-time browsing downloads only selected paths without changing the saved scope', async () => {
  const target={host:'server',remotePath:'/project'}, folder={uri:{toString:()=> 'workspace'}};let sent, writes=0, directory='/project/results', shown;
  const choices=[{id:'files'},[{file:{name:' a.csv'}},{file:{name:'b.csv'}}]];
  const box={resolveLocalWorkspacePath:()=> 'C:\\project',readSftpConfig:()=>target,getWorkspaceFolderForFile:()=>folder,
    confirmTransferPath:async()=>{},pickRemoteDirectory:async()=>directory,listRemoteFiles:async()=>[],formatBytes:String,
    relativeRemoteScopePath:(_root,value)=>value==='/project'?'.':value.slice('/project/'.length),explicitDownloadScope:({paths})=>{assert.ok(paths.length);},
    assertWorkspaceStillOpen:()=>{},assertTransferTargetUnchanged:()=>{},syncFromRemote:async options=>{sent=options;return {ok:true};},
    writeTargetDownloadScope:()=>{writes++;},formatError:e=>e.message,
    vscode:{window:{showQuickPick:async items=>{shown=items;return choices.shift();},showErrorMessage:message=>{box.error=message;}}}};
  vm.createContext(box);vm.runInContext(slice('async function downloadRemoteSelection(', 'async function previewDownloadScope('),box);
  assert.equal((await box.downloadRemoteSelection({})).ok,true);assert.deepEqual(Array.from(sent.paths),['results/ a.csv','results/b.csv']);
  assert.equal(sent.expectedWorkspaceUri,'workspace');assert.equal(sent.expectedTransferTarget,target);assert.equal(writes,0);
  choices.push({id:'folder'}); await box.downloadRemoteSelection({}); assert.deepEqual(Array.from(sent.paths),['results']);
  sent=undefined; directory='/project'; choices.push(undefined); assert.equal((await box.downloadRemoteSelection({})).cancelled,true);
  assert.ok(!shown.some(item=>item.id==='folder')); assert.equal(sent,undefined); assert.equal(writes,0);
});

test('scoped preview and actual archive use the same file selection and byte sizes', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'g005-b52-preview-'));fs.mkdirSync(path.join(root,'data'));
  fs.writeFileSync(path.join(root,'data','one.csv'),'1234');fs.writeFileSync(path.join(root,'data','two.txt'),'ignored');
  fs.writeFileSync(path.join(root,'data','large.csv'),Buffer.alloc(1100000));
  const box={Buffer,normalizeDownloadScope:value=>value};vm.createContext(box);
  vm.runInContext(slice('function createRemoteDownloadScript(', 'function createDefaultDownloadPreviewScript('),box);
  const scope={paths:['data'],extensions:['.csv'],maxFileSizeMB:1};
  const run=(preview,mode)=>{
    const code=box.createRemoteDownloadScript(root,scope,preview);
    const p=spawnSync('python',['-B','-X','utf8',path.join(__dirname,'downloadPreviewB52.py'),Buffer.from(code).toString('base64'),mode],
      {encoding:'utf8',timeout:10000,windowsHide:true});assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);
  };
  const preview=run(true,'preview');
  assert.deepEqual(preview,[{path:'data/one.csv',sizeBytes:4,kind:'file'}]);
  assert.deepEqual(run(false,'archive'),preview);
});

test('default preview follows the same tar excludes as ordinary download', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'g005-b52-default-'));fs.mkdirSync(path.join(root,'node_modules'));
  fs.mkdirSync(path.join(root,'nested','data','private'),{recursive:true});fs.mkdirSync(path.join(root,'data'),{recursive:true});
  fs.writeFileSync(path.join(root,'keep name.txt'),'hello');fs.writeFileSync(path.join(root,'node_modules','skip.js'),'skip');
  fs.writeFileSync(path.join(root,'data','skip.tmp'),'skip');fs.writeFileSync(path.join(root,'nested','data','private','skip.bin'),'skip');
  fs.writeFileSync(path.join(root,'nested','data','keep.csv'),'123');
  const box={DEFAULT_HANDOFF_MARKER:'.simple-sftp-handoff.json'};vm.createContext(box);
  vm.runInContext(slice('function createDefaultDownloadPreviewScript(', 'function appendProcessOutput('),box);
  const ignore=['node_modules','*.tmp','data/private/*.bin'];
  const code=box.createDefaultDownloadPreviewScript({remotePath:root,ignore});
  const p=spawnSync('python',['-B','-X','utf8',path.join(__dirname,'downloadPreviewB52.py'),Buffer.from(code).toString('base64'),'preview'],
    {encoding:'utf8',timeout:10000,windowsHide:true});assert.equal(p.status,0,p.stderr);
  const preview=JSON.parse(p.stdout).sort((a,b)=>a.path.localeCompare(b.path));
  const tar=spawnSync('tar',['-cf','-',...box.getTarExcludeArgs(ignore),'.'],{cwd:root,encoding:null,timeout:10000,windowsHide:true});
  assert.equal(tar.status,0,String(tar.stderr));
  const listed=spawnSync('tar',['-tf','-'],{input:tar.stdout,encoding:'utf8',timeout:10000,windowsHide:true});assert.equal(listed.status,0,listed.stderr);
  const names=listed.stdout.split(/\r?\n/).filter(name=>name && !name.endsWith('/')).map(name=>name.replace(/^\.\//,''));
  assert.deepEqual(preview.map(row=>row.path).sort(),names.sort());
  assert.deepEqual(preview,[{path:'keep name.txt',sizeBytes:5,kind:'file'},{path:'nested/data/keep.csv',sizeBytes:3,kind:'file'}]);
});
