const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
function slice(a,b) { const start = source.indexOf(a), end = source.indexOf(b,start); assert.ok(start >= 0 && end > start, a); return source.slice(start,end); }
function fixture() {
  const state = { files: new Map(), picks: [], inputs: [], warnings: [], calls: [], writes: 0 };
  const fakeFs = { readFileSync: file => { if (!state.files.has(file)) throw Object.assign(Error('missing'), { code:'ENOENT' }); return state.files.get(file); },
    mkdirSync: () => {}, writeFileSync: (file,value) => { state.writes++; state.files.set(file,value); } };
  const target = { host:'worker',remotePath:'/project',username:'alice',port:22 };
  const box = { Buffer, path, fs: fakeFs, TARGET_DOWNLOAD_SCOPE_STATE:'scope.json', DEFAULT_DOWNLOAD_EXTENSIONS:['*'], DEFAULT_DOWNLOAD_MAX_FILE_SIZE_MB:1024,
    targetScopeKey: () => 'worker', targetDownloadScopeStatePath: local => path.join(local,'simple_cluster','scope.json'), resolveLocalWorkspacePath: () => 'C:\\project', readSftpConfig: () => target,
    confirmTransferPath: async () => {}, formatError: error => error.message, formatBytes: String,
    pickRemoteDirectory: async () => '/project', shellQuote: x => "'"+x+"'", getSshArgs: (_target,command) => [command],
    watchTransferProcess: () => ({receive:()=>{}}),
    execFile: (_bin,args,_options,callback) => { state.calls.push(args); const child = new EventEmitter(); child.stdout=new EventEmitter();
      queueMicrotask(() => callback(null,Buffer.from(' leading.csv\x004\x00','utf8'),Buffer.alloc(0))); return child; },
    vscode: { window: {
      showQuickPick: async (items,options) => { const choice=state.picks.shift(); return typeof choice === 'function' ? choice(items,options) : choice; },
      showInputBox: async () => state.inputs.shift(), showWarningMessage: async (...args) => { state.warnings.push(args); return args[0].startsWith('保存下载范围更改') ? (state.review ?? '确认保存') : state.confirm; },
      showInformationMessage: () => {}, showErrorMessage: message => { state.error=message; },
    } },
  };
  vm.createContext(box);
  vm.runInContext(slice('function normalizeDownloadExtensions(', 'function mergeIgnorePatterns('),box);
  vm.runInContext(slice('function decodeRemoteListing(', 'async function writeWorkspace('),box);
  vm.runInContext(slice('function createRemoteDownloadScript(', 'function getTarExcludeArgs('),box);
  return { box,state };
}

test('multiple scope edits save together and cancellation preserves the old scope', async () => {
  const { box, state } = fixture(), target = {host:'worker',remotePath:'/project'};
  box.writeTargetDownloadScope('C:\\project',{},target,{paths:['old.csv'],extensions:['.csv'],maxFileSizeMB:8});
  state.writes = 0;
  state.picks.push({id:'extensions'},{id:'max-size'},{id:'file'}, items => items,
    {id:'remove'}, items => items.filter(item => item.label === 'old.csv'), {id:'save'});
  state.inputs.push('.json', '5');
  const result = await box.configureDownloadScopeCore({});
  assert.equal(state.writes, 1); assert.deepEqual(Array.from(result.scope.paths), [' leading.csv']);
  assert.deepEqual(Array.from(result.scope.extensions), ['.json']); assert.equal(result.scope.maxFileSizeMB, 5);
  assert.match(state.warnings[0][0], /新增路径： leading\.csv/); assert.match(state.warnings[0][0], /移除路径：old\.csv/);
  assert.match(state.warnings[0][0], /\.csv → \.json/); assert.match(state.warnings[0][0], /8 MB → 5 MB/);
  state.writes = 0; state.picks.push({id:'extensions'}, {id:'cancel'}); state.inputs.push('.txt');
  assert.equal((await box.configureDownloadScopeCore({})).cancelled, true); assert.equal(state.writes, 0);
  assert.deepEqual(Array.from(box.readTargetDownloadScope('C:\\project',{},target,false,true).extensions), ['.json']);
});

test('directory and file listing errors keep choices in this window until explicit save', async () => {
  const { box, state } = fixture();
  let browse = 0;
  box.pickRemoteDirectory = async () => {
    if (++browse === 2) throw Error("fixture directory error");
    return "/project/chosen";
  };
  box.listRemoteFiles = async () => { throw Error("fixture listing error"); };
  state.inputs.push(".json");
  state.picks.push({id:"extensions"}, {id:"folder"}, {id:"folder"}, {id:"file"}, items => {
    assert.equal(state.writes, 0);
    assert.equal(items.find(row => row.id === "remove").description, "chosen");
    assert.equal(items.find(row => row.id === "extensions").description, ".json");
    return {id:"save"};
  });
  const result = await box.configureDownloadScopeCore({});
  assert.deepEqual(Array.from(result.scope.paths), ["chosen"]);
  assert.deepEqual(Array.from(result.scope.extensions), [".json"]);
  assert.equal(state.warnings.filter(([message]) => message.includes("远端浏览失败")).length, 2);
  assert.equal(state.writes, 1);
  state.picks.push({id:"file"}, {id:"cancel"});
  assert.equal((await box.configureDownloadScopeCore({})).cancelled, true);
  assert.equal(state.writes, 1);
});

test('a failed browse retains the draft for preview and cancellation leaves the saved scope unchanged', async () => {
  const {box,state}=fixture(), target={host:'worker',remotePath:'/project'};
  box.writeTargetDownloadScope('C:\\project',{},target,{paths:['keep.txt'],extensions:['.txt'],maxFileSizeMB:8});
  state.writes=0;
  box.pickRemoteDirectory=async()=>'/project/newdir';
  box.listRemoteFiles=async()=>{throw Error('fixture listing error');};
  state.picks.push({id:'folder'}, {id:'file'}, {id:'preview'}, (items,options)=>{
    assert.equal(options.title,'已选远端下载路径');
    assert.deepEqual(Array.from(items,item=>item.label),['keep.txt','newdir']);
    assert.equal(state.writes,0);
    return undefined;
  }, {id:'cancel'});
  const result=await box.configureDownloadScopeCore({});
  assert.equal(result.cancelled,true);
  assert.equal(state.writes,0);
  assert.deepEqual(Array.from(box.readTargetDownloadScope('C:\\project',{},target,false,true).paths),['keep.txt']);
  assert.equal(state.warnings.filter(([message])=>message.includes('远端浏览失败')).length,1);
});

test('invalid folders and Windows file names return to the current scope without saving or listing outside it', async () => {
  const { box, state } = fixture();
  const directories = ['/project/chosen', '/outside', '/outside', '/project/list'];
  const listed = [];
  box.pickRemoteDirectory = async () => directories.shift();
  box.listRemoteFiles = async (_target, dir) => {
    listed.push(dir);
    return [{name:'invalid:name.csv', sizeBytes:1}];
  };
  state.picks.push({id:'folder'}, {id:'folder'}, {id:'file'}, {id:'file'}, items => items, items => {
    assert.equal(items.find(item => item.id === 'remove').description, 'chosen');
    assert.equal(state.writes, 0);
    return {id:'save'};
  });
  const result = await box.configureDownloadScopeCore({});
  assert.deepEqual(listed, ['/project/list']);
  assert.deepEqual(Array.from(result.scope.paths), ['chosen']);
  assert.equal(state.warnings.filter(([message]) => message.includes("远端浏览失败")).length, 3);
  assert.equal(state.writes, 1);
});

test('download scope editing acquires only the download scope settings file', async () => {
  const {box}=fixture(), local='C:\\project';
  box.withHostOperationLease=async (action,label,root,work,resources)=>{
    assert.equal(action,'configure-download-scope');
    assert.equal(root,local);
    assert.equal(resources.length,1);
    assert.equal(resources[0].server,'local');
    assert.equal(resources[0].project,local);
    assert.equal(resources[0].target,path.join(local,'simple_cluster','scope.json'));
    return work();
  };
  assert.equal((await box.configureDownloadScope()).cancelled,true);
});

test('filters saved before a path survive file selection and reach the remote archive script unchanged', async () => {
  const {box,state}=fixture();
  state.picks.push({id:'extensions'}, {id:'save'}); state.inputs.push('.csv'); await box.configureDownloadScopeCore({});
  state.picks.push({id:'max-size'}, {id:'save'}); state.inputs.push('8'); await box.configureDownloadScopeCore({});
  state.picks.push({id:'file'}, items => items, {id:'save'});
  const result=await box.configureDownloadScopeCore({});
  assert.equal(result.ok,true); assert.deepEqual(Array.from(result.scope.paths),[' leading.csv']);
  assert.deepEqual(Array.from(result.scope.extensions),['.csv']); assert.equal(result.scope.maxFileSizeMB,8);
  assert.equal(state.calls.length,1); assert.match(state.calls[0][0],/-printf/);
  const script=box.createRemoteDownloadScript('/project',result.scope);
  const payload=/base64\.b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(script);
  assert.ok(payload); const scope=JSON.parse(Buffer.from(payload[1],'base64').toString('utf8'));
  assert.deepEqual(scope.paths,[' leading.csv']); assert.deepEqual(scope.extensions,['.csv']); assert.equal(scope.maxFileSizeMB,8);
});

test('removing last path is unselected by default and requires explicit full-project confirmation', async () => {
  const {box,state}=fixture();
  box.writeTargetDownloadScope('C:\\project',{}, {host:'worker',remotePath:'/project'}, {paths:['a.txt'],extensions:['.txt'],maxFileSizeMB:8});
  const choose = items => { assert.equal(items[0].picked,undefined); return [items[0]]; };
  state.picks.push({id:'remove'},choose,{id:'save'},{id:'cancel'}); state.confirm=undefined;
  assert.equal((await box.configureDownloadScopeCore({})).cancelled,true);
  assert.deepEqual(Array.from(box.readTargetDownloadScope('C:\\project',{}, {host:'worker'},false,true).paths),['a.txt']);
  state.picks.push({id:'remove'},choose,{id:'save'}); state.confirm='移除并使用整项目规则';
  const result=await box.configureDownloadScopeCore({}); assert.equal(result.ok,true); assert.equal(result.scope.paths.length,0);
  assert.ok(state.warnings.some(args => /整项目内置规则/.test(args[0])));
  assert.equal(box.readTargetDownloadScope('C:\\project',{}, {host:'worker'}),null);
  assert.deepEqual(Array.from(box.readTargetDownloadScope('C:\\project',{}, {host:'worker'},false,true).extensions),['.txt']);
});

test('listing preserves exact names and rejects unsupported Windows targets instead of rewriting them', () => {
  const {box}=fixture();
  assert.deepEqual(Array.from(box.decodeRemoteListing(Buffer.from(' name \x00tab\tname\x00line\nname\x00'),1)).sort(), [' name ','line\nname','tab\tname'].sort());
  assert.equal(box.normalizeDownloadScopePath(' leading.csv'),' leading.csv');
  for (const name of ['trailing ', 'tab\tname', 'slash\\name', 'a:b', 'CON.txt', 'end.'])
    assert.throws(() => box.normalizeDownloadScopePath(name), /Windows 本机/);
  assert.throws(() => box.decodeRemoteListing(Buffer.from([0xff,0]),1),/UTF-8/);
});


test('API read exposes saved empty-path filters and confirmation states the full-project consequence', async () => {
  const {box,state}=fixture(); const target={host:'worker',remotePath:'/project'};
  box.writeTargetDownloadScope('C:\\project',{},target,{paths:[],extensions:['.csv'],maxFileSizeMB:8});
  box.apiTransferSftp=()=>target; box.requireApiConfirmation=(_params,detail)=>{ state.confirmation=detail; };
  box.configureDownloadScope=async options=>box.configureDownloadScopeCore(options);
  box.publishLocalApiEvent=()=>{};
  vm.runInContext(slice('function createLocalApiMethods(', 'function requireApiConfirmation('),box);
  const methods=box.createLocalApiMethods();
  const read=await methods['downloadScope.read']({localPath:'C:\\project'});
  assert.deepEqual(Array.from(read.scope.extensions),['.csv']); assert.equal(read.scope.maxFileSizeMB,8);
  await methods['downloadScope.configure']({localPath:'C:\\project',paths:[]});
  assert.match(state.confirmation.operation,/整项目内置规则/);
});


test('remote archive refuses unsupported names and case collisions before emitting bytes', () => {
  const {spawnSync}=require('node:child_process'); const {box}=fixture();
  const script=box.createRemoteDownloadScript('/virtual',{paths:['.'],extensions:['*'],maxFileSizeMB:8});
  for (const mode of ['invalid','collision']) {
    const result=spawnSync('python',['-B','-X','utf8',path.join(__dirname,'download_scope_windows_probe.py'),Buffer.from(script).toString('base64'),mode],
      {encoding:null,timeout:10000,windowsHide:true});
    assert.equal(result.status,0, result.stderr.toString('utf8')); assert.equal(result.stdout.toString('utf8'),'expected rejection; no archive bytes\n');
  }
});


test('manual directory input preserves trailing spaces and refuses unsupported selected names', async () => {
  const {box,state}=fixture(); box.listRemoteDirs=async()=>[];
  vm.runInContext(slice('async function pickRemoteDirectory(', 'function decodeRemoteListing('),box);
  state.picks.push({kind:'manual'}); state.inputs.push('/project/name ');
  const chosen=await box.pickRemoteDirectory({remoteBase:'/project',sftp:{},showHiddenTopLevel:true});
  assert.equal(chosen,'/project/name ');
  assert.throws(()=>box.relativeRemoteScopePath('/project',chosen),/Windows 本机/);
});

test('legacy API and saved paths retain Windows separator compatibility while listed names stay exact', () => {
  const {box,state}=fixture();
  assert.deepEqual(Array.from(box.explicitDownloadScope({paths:['results\\file.csv']}).paths),['results/file.csv']);
  const file=path.join('C:\\project','simple_cluster','scope.json');
  state.files.set(file,JSON.stringify({worker:{paths:['results\\file.csv'],extensions:['.csv'],maxFileSizeMB:8}}));
  assert.deepEqual(Array.from(box.readTargetDownloadScope('C:\\project',{}, {host:'worker'}).paths),['results/file.csv']);
  assert.throws(()=>box.normalizeDownloadScopePath('results\\file.csv'),/Windows 本机/);
});
