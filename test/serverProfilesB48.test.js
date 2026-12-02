const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
function slice(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start); return source.slice(a, b);
}
function fixture() {
  const home = 'C:\\fixture', ssh = path.join(home, '.ssh'), shared = path.join(home, 'shared');
  const files = new Map(), directories = new Map();
  const config = path.join(ssh, 'config'), profiles = path.join(shared, 'servers.json');
  const fakeFs = {
    existsSync: file => files.has(file),
    readFileSync: file => { if (!files.has(file)) throw Object.assign(Error('not found'), { code: 'ENOENT' }); return files.get(file); },
    readdirSync: dir => { if (!directories.has(dir)) throw Object.assign(Error('not found'), { code: 'ENOENT' }); return directories.get(dir); },
    mkdirSync: () => {}, writeFileSync: (file, text) => files.set(file, text),
    renameSync: (from, to) => { files.set(to, files.get(from)); },
  };
  const box = { fs: fakeFs, path, process, os: { homedir: () => home }, SHARED_SERVER_DIR: shared, SHARED_SERVER_FILE: profiles,
    serverStatusButton: { }, vscode: { window: { showQuickPick: async () => undefined, showWarningMessage: () => {} } } };
  vm.createContext(box); vm.runInContext(slice('function emptySharedServers(', 'class ActionTreeProvider'), box);
  return { box, files, directories, config, profiles, ssh };
}

test('SSH import enumerates aliases across scoped Include and ignores unrelated Match conditions', () => {
  const { box, files, directories, config, ssh } = fixture();
  const inc = path.join(ssh, 'conf.d'); directories.set(inc, ['01-targets.conf']);
  files.set(config, 'Include conf.d/0[12]-targets.conf\nHost alpha beta # shared aliases\n  HostName ignored.example\nHost gate\n Include scoped.conf\nMatch exec "echo unsafe"\n Include forbidden.conf\nHost after\n HostName after.example\n');
  files.set(path.join(inc, '01-targets.conf'), 'Host alpha gamma\n HostName internal.example\n');
  files.set(path.join(ssh, 'scoped.conf'), 'Host gate\n HostName valid.example\nHost leak\n HostName wrong.example\n');
  files.set(path.join(ssh, 'forbidden.conf'), 'Host forbidden\n');
  const result = JSON.parse(JSON.stringify(box.readProfilesFromSshConfig()));
  assert.deepEqual(result.map(x => [x.id, x.host]), [
    ['alpha', 'alpha'], ['gamma', 'gamma'], ['beta', 'beta'], ['gate', 'gate'], ['after', 'after'],
  ]);
  assert.equal(result.some(x => x.id === 'leak' || x.id === 'forbidden'), false);
});

test('imported alias reaches project and API SSH arguments while explicit target wins', () => {
  const { box, files, config } = fixture();
  files.set(config, 'Host alpha\n HostName resolved.example\n IdentityFile ~/.ssh/key\n ProxyJump gateway\n Port 2201\n');
  const profile = box.readProfilesFromSshConfig()[0];
  Object.assign(box, { firstNonEmpty: (...values) => values.find(value => value !== undefined && value !== null && String(value).trim()) || '',
    normalizeSshPort: (value, fallback = 22) => Number(value) || fallback, defaultConnectTimeoutSeconds: 5,
    getActiveSharedServer: () => profile, sharedServerForOptions: () => profile,
    requestedRemotePath: params => params.remotePath || '', resolvedConnectTimeoutSeconds: () => 5,
  });
  vm.runInContext(slice('function resolveCreateProjectTarget(', 'async function showCurrentTarget('), box);
  vm.runInContext(slice('function apiTransferSftp(', 'function publicServerRecord('), box);
  vm.runInContext(slice('function getSshTarget(', 'function normalizeSshPort('), box);
  const cfg = { get: key => ({ remoteBase: '/root', localBase: 'C:\\projects' })[key] };
  const project = box.resolveCreateProjectTarget(profile, cfg);
  const api = box.apiTransferSftp({ remotePath: '/root' });
  assert.equal(project.sftp.host, 'alpha'); assert.equal(api.host, 'alpha');
  for (const target of [project.sftp, api]) {
    const args = box.getSshArgs(target, 'true');
    assert.equal(args[args.length - 2], 'alpha'); assert.equal(args.includes('-p'), false);
  }
  assert.equal(box.apiTransferSftp({ host: 'manual', remotePath: '/root' }).host, 'manual');
});

test('reimport preserves disabled state and other record fields', () => {
  const { box, files, config, profiles } = fixture();
  files.set(config, 'Host alpha\n HostName new.example\n');
  files.set(profiles, JSON.stringify({ activeServerId: '', servers: [{ id: 'alpha', label: 'My server', enabled: false, remotePath: '/keep' }] }));
  box.importSharedSshConfigCore();
  const result = JSON.parse(files.get(profiles));
  assert.equal(result.servers[0].enabled, false); assert.equal(result.servers[0].remotePath, '/keep');
  assert.equal(result.servers[0].host, 'alpha'); assert.equal(result.servers[0].label, 'My server'); assert.equal(result.activeServerId, '');
});

test('selector refreshes list and retains concurrent edits before choosing active server', async () => {
  const { box, files, profiles } = fixture();
  files.set(profiles, JSON.stringify({ activeServerId: 'a', servers: [{ id: 'a', host: 'old' }, { id: 'b', host: 'bee' }] }));
  const lists = []; let count = 0;
  box.vscode.window.showQuickPick = async items => {
    lists.push(items); count++;
    if (count === 1) {
      files.set(profiles, JSON.stringify({ activeServerId: 'b', extra: 'keep', servers: [{ id: 'a', host: 'changed' }, { id: 'b', host: 'bee' }, { id: 'c', host: 'new' }] }));
      return items.find(item => item.id === '__refresh');
    }
    assert.match(items.find(item => item.id === 'b').description, /当前/);
    assert.ok(items.some(item => item.id === 'c'));
    files.set(profiles, JSON.stringify({ activeServerId: 'b', extra: 'keep', servers: [{ id: 'a', host: 'changed' }, { id: 'b', host: 'edited-again' }, { id: 'c', host: 'new' }] }));
    return items.find(item => item.id === 'a');
  };
  await box.selectServer();
  const result = JSON.parse(files.get(profiles));
  assert.equal(result.activeServerId, 'a'); assert.equal(result.servers[1].host, 'edited-again');
  assert.equal(result.servers.length, 3); assert.equal(result.extra, 'keep'); assert.equal(lists.length, 2);
});

test('selector refuses a server disabled while the picker is open', async () => {
  const { box, files, profiles } = fixture();
  files.set(profiles, JSON.stringify({ activeServerId: 'a', servers: [{ id: 'a', host: 'old' }] }));
  let calls = 0, warnings = 0;
  box.vscode.window.showWarningMessage = () => { warnings++; };
  box.vscode.window.showQuickPick = async items => {
    if (calls++) return undefined;
    files.set(profiles, JSON.stringify({ activeServerId: '', servers: [{ id: 'a', host: 'old', enabled: false }] }));
    return items.find(item => item.id === 'a');
  };
  await box.selectServer();
  assert.equal(warnings, 1); assert.equal(JSON.parse(files.get(profiles)).servers[0].enabled, false);
  assert.equal(JSON.parse(files.get(profiles)).activeServerId, '');
});
