const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
function slice(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}

test('project creation requires a specific rebind decision and does not open on dismissal', async () => {
  const files = new Map(), writes = [], commands = [], choices = [];
  const old = { host: 'old', username: 'alice', port: 22, remotePath: '/old' };
  const selected = { host: 'new', username: 'bob', port: 22, remotePath: '/project' };
  const config = path.join('C:/projects/project', '.vscode', 'sftp.json');
  files.set(config, JSON.stringify(old));
  const box = { path, fs: { readFileSync(file) { if (!files.has(file)) throw Object.assign(Error('missing'), { code: 'ENOENT' }); return files.get(file); } },
    normalizeSshPort: (value, fallback) => Number(value) || fallback,
    formatSftpTargetSummary: (_root, target) => `${target.username}@${target.host}:${target.remotePath}`,
    resolveCreateProjectTargetForOptions: () => ({ localBase: 'C:/projects', remoteBase: '/', sftp: selected }),
    pickRemoteDirectory: async () => '/project', confirmTransferPath: async () => {},
    withHostOperationLease: async (_a, _b, _root, fn) => fn(), writeWorkspace: async value => writes.push(value),
    vscode: { workspace: { getConfiguration: () => ({ get: () => false }) }, window: {
      showWarningMessage: async message => { choices.push(message); return box.choice; },
      showInformationMessage: async () => undefined, showErrorMessage: message => { box.error = message; },
      showOpenDialog: async () => [{ fsPath: 'C:/alternate' }],
    }, commands: { executeCommand: async (...args) => commands.push(args) }, Uri: { file: value => value } } };
  vm.createContext(box); vm.runInContext(slice('async function createOrOpenProject(', 'function resolveCreateProjectTargetForOptions('), box);
  await assert.rejects(box.createOrOpenProject({ apiMode: true, remotePath: '/project' }), /不能通过创建项目隐式重绑/);
  assert.equal(writes.length, 0);
  box.choice = '选择其他本地目录'; await box.createOrOpenProject();
  assert.equal(writes[0].localPath, 'C:/alternate'); assert.equal(commands.length, 0);
  assert.match(choices[0], /alice@old:\/old/); assert.match(choices[0], /bob@new:\/project/);
  box.choice = '明确重绑'; await box.createOrOpenProject(); assert.equal(writes[1].localPath, path.join('C:/projects', 'project'));
  box.confirmTransferPath = async () => files.set(config, JSON.stringify({ ...old, host: 'changed' }));
  await box.createOrOpenProject(); assert.match(box.error, /确认期间发生变化/); assert.equal(writes.length, 2);
});

test('multi-root commands bind the active or explicitly selected workspace', async () => {
  const a = { name: 'a', uri: { toString: () => 'file:a' } }, b = { name: 'b', uri: { toString: () => 'file:b' } };
  const box = { vscode: { workspace: { workspaceFolders: [a, b], getWorkspaceFolder: () => b }, window: {
    activeTextEditor: { document: { uri: {} } }, showQuickPick: async items => items[0],
  } }, getWorkspaceRoot: folder => folder.name };
  vm.createContext(box); vm.runInContext(slice('function assertWorkspaceStillOpen(', 'function workspaceMappingConfig('), box);
  const run = async options => options.localPath;
  assert.equal(await box.withSelectedWorkspace({}, run), 'b');
  box.vscode.window.activeTextEditor = undefined;
  assert.equal(await box.withSelectedWorkspace({}, run), 'a');
  assert.equal(await box.withSelectedWorkspace({ localPath: 'explicit' }, run), 'explicit');
  box.vscode.workspace.workspaceFolders = [b]; assert.throws(() => box.assertWorkspaceStillOpen('file:a'), /工作区已变化/);
});

test('handoff prompt binds its original target on both marker success and failure', async () => {
  const folder = { uri: { toString: () => 'file:a' } }, target = { host: 'h', username: 'u', port: 22, remotePath: '/a' };
  let current = target, markerFails = false, synced = [];
  const box = { promptedWorkspaces: new Set(), DEFAULT_HANDOFF_MARKER: 'marker',
    getPrimaryWorkspaceFolder: () => folder, getWorkspaceRoot: () => 'C:/a', readSftpConfig: () => current,
    readRemoteHandoffMarker: async () => { if (markerFails) throw Error('offline'); return null; }, getDeviceName: () => 'device',
    formatError: error => error.message, formatTime: value => value,
    assertWorkspaceStillOpen: uri => { if (!box.vscode.workspace.workspaceFolders.some(item => item.uri.toString(true) === uri)) throw Error('工作区已变化'); },
    assertTransferTargetUnchanged: (a, b) => { if (!b || a.host !== b.host || a.remotePath !== b.remotePath) throw Error('目标变化'); },
    syncFromRemote: async (...args) => synced.push(args),
    vscode: { workspace: { workspaceFolders: [folder], getConfiguration: () => ({ get: () => true }) }, window: {
      showInformationMessage: async () => '远端同步到本地', showWarningMessage: async () => '远端同步到本地',
    } } };
  vm.createContext(box); vm.runInContext(slice('async function maybePromptForHandoff(', 'async function syncFromRemote('), box);
  await box.maybePromptForHandoff(); assert.equal(synced[0][0].localPath, 'C:/a'); assert.equal(synced[0][1], target);
  box.promptedWorkspaces.clear(); markerFails = true; await box.maybePromptForHandoff(); assert.equal(synced.length, 2);
  box.promptedWorkspaces.clear(); box.vscode.window.showWarningMessage = async () => { current = { ...target, host: 'other' }; return '远端同步到本地'; };
  await assert.rejects(box.maybePromptForHandoff(), /目标变化/); assert.equal(synced.length, 2);
});

test('handoff sync rechecks its original target after path confirmation', async () => {
  const target = { host: 'h', remotePath: '/a' }; let current = target, downloads = 0;
  const box = { getPrimaryWorkspaceFolder: () => ({}), getWorkspaceRoot: () => 'C:/a',
    readSftpConfig: () => current, assertWorkspaceStillOpen: () => {},
    assertTransferTargetUnchanged: (expected, actual) => { if (expected.host !== actual.host) throw Error('目标变化'); },
    confirmTransferPath: async () => { current = { ...target, host: 'other' }; },
    resolveDownloadSftp: () => target, readTargetDownloadScope: () => null,
    downloadRemoteToLocal: async () => { downloads++; }, formatError: error => error.message,
    vscode: { window: { showErrorMessage: message => { box.error = message; } } } };
  vm.createContext(box); vm.runInContext(slice('async function syncFromRemoteCore(', 'async function markHandoffReady('), box);
  await box.syncFromRemoteCore({ localPath: 'C:/a', expectedWorkspaceUri: 'file:a', expectedTransferTarget: target }, target);
  assert.match(box.error, /目标变化/); assert.equal(downloads, 0);
});


test('current target button opens the selected remote workspace configuration', async () => {
  const a = { uri: { path: '/workspaces/a', scheme: 'vscode-remote' } };
  const b = { uri: { path: '/workspaces/b', scheme: 'vscode-remote' } };
  const roots = new Map([[a, 'D:\\projects\\a'], [b, 'D:\\projects\\b']]);
  const read = [], shown = [], opened = [];
  const box = { path, getPrimaryWorkspaceFolder: () => a, getWorkspaceRoot: folder => roots.get(folder || a),
    getWorkspaceFolderForFile: file => [...roots].find(([, root]) => path.win32.normalize(root).toLowerCase() === path.win32.normalize(file).toLowerCase())?.[0] || null,
    workspaceLocationForFolder: folder => folder ? { hostPath: roots.get(folder), remote: true, editorUri: `vscode-remote://dev${folder.uri.path}` } : null,
    readSftpConfig: root => { read.push(root); return { host: root === roots.get(b) ? 'server-b' : 'external', remotePath: '/target' }; },
    normalizeSshPort: (port, fallback) => port || fallback,
    vscode: { Uri: { joinPath: (uri, ...parts) => ({ scheme: uri.scheme, path: [uri.path, ...parts].join('/') }), file: value => ({ scheme: 'file', path: value }) },
      workspace: { openTextDocument: async uri => { opened.push(uri); return uri; } },
      window: { showInformationMessage: async message => { shown.push(message); return '打开 sftp.json'; }, showTextDocument: async () => {} } } };
  vm.createContext(box);
  vm.runInContext(slice('async function showCurrentTarget(', 'async function updateWorkspaceTarget('), box);
  vm.runInContext(slice('function workspaceEditorUriForRelative(', 'function transferPathConfirmationKey('), box);
  await box.showCurrentTarget({ localPath: roots.get(b) });
  assert.equal(read[0], roots.get(b)); assert.match(shown[0], /server-b/);
  assert.match(shown[0], /vscode-remote:\/\/dev\/workspaces\/b/);
  assert.equal(opened[0].scheme, 'vscode-remote'); assert.equal(opened[0].path, '/workspaces/b/.vscode/sftp.json');
  await box.showCurrentTarget({ localPath: 'D:\\outside' });
  assert.doesNotMatch(shown[1], /workspaces\/a/);
  assert.equal(opened[1].scheme, 'file'); assert.equal(opened[1].path, path.join('D:\\outside', '.vscode', 'sftp.json'));
});


test('file upload maps the selected remote root consistently for scope, confirmation and execution', async () => {
  const local = { uri: { scheme: 'file', path: '/a' } };
  const remote = { uri: { scheme: 'vscode-remote', path: '/workspaces/b' } };
  const hostRoot = 'D:\\projects\\b';
  const expectedFile = path.win32.join(hostRoot, 'sub', 'sample.txt');
  const target = { host: 'server-b', remotePath: '/destination' };
  let scope, confirmation, uploaded;
  const box = { path, Buffer, crypto: require('node:crypto'),
    resolveWorkspaceLocation: require('../workspace-path').resolveWorkspaceLocation,
    workspaceMappingConfig: () => ({ hostRoot: 'D:\\projects', containerRoot: '/workspaces' }),
    getPrimaryWorkspaceFolder: () => local,
    getWorkspaceFolderForFile: value => path.win32.normalize(value).toLowerCase().startsWith(path.win32.normalize(hostRoot).toLowerCase()) ? remote : null,
    workspaceLocationForFolder: folder => folder === remote ? { remote: true, hostPath: hostRoot } : { remote: false, hostPath: 'C:\\a' },
    vscode: { workspace: { workspaceFolders: [local, remote] }, window: { showErrorMessage: () => {} } },
    fs: { existsSync: value => value === expectedFile, lstatSync: () => ({ isFile: () => true }), statSync: () => ({ size: 7 }) },
    resolveUploadSftp: () => target, sanitizeRelativeUploadPath: value => value, toPosixPath: value => value.replace(/\\/g, '/'),
    remoteResourceServer: () => 'server-b:22', setUploadOperationStage: () => {},
    confirmTransferPath: async details => { confirmation = details; },
    transferContext: { getStore: () => ({ uploadFilesScope: scope }) },
    runUploadWithProgress: async (_options, _title, run) => run(),
    runLocalTarUpload: async details => { uploaded = details; return {}; }, transferTimeoutMs: () => 1000,
  };
  vm.createContext(box);
  vm.runInContext(slice('function resolveLocalWorkspacePath(', 'function workspaceEditorUriForRelative('), box);
  vm.runInContext(slice('function uploadFileTargets(', 'function workspaceUploadTransferScope('), box);
  vm.runInContext(slice('function filesSummary(', 'function readSftpConfig('), box);
  vm.runInContext(slice('async function uploadFilesCore(', 'function resolveUploadSftp('), box);
  const options = { apiMode: true, localPath: '/workspaces/b', files: ['/workspaces/b/sub/sample.txt'] };
  scope = box.uploadFilesTransferScope('upload.files', options);
  const result = await box.uploadFilesCore(options);
  assert.equal(result.ok, true);
  assert.equal(confirmation.localPath, hostRoot); assert.equal(confirmation.detail, expectedFile);
  assert.equal(scope.resources[0].path, '/destination/sample.txt');
  assert.equal(uploaded.localPath, hostRoot); assert.equal(uploaded.uploadPlan.files[0].fullPath, expectedFile);
  assert.equal(uploaded.uploadPlan.files[0].relativePath, 'sample.txt');
});
