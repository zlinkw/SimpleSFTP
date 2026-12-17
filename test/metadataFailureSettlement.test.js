const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
const slice = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));

test('only an exact recorded create-only refusal releases the stopped writer lease', async () => {
  for (const [sameProof, active, expectedRelease] of [[true, 0, true], [false, 0, false], [true, 1, false]]) {
    const context = new AsyncLocalStorage();
    const proof = { operationId: 'op', operationInstanceId: 'instance', code: 'CREATE_ONLY_TARGET_EXISTS' };
    const row = { operationInstanceId: 'instance', origin: { createOnly: true }, transferScope: { createOnly: true },
      recovery: { kind: 'create-only-refused', proof }, resourceLeaseKeys: [] };
    let releases = 0;
    const box = { crypto, path, transferContext: context, currentApiRequestContext: () => undefined,
      transferOperationLedger: new Map([['op', row]]), transferOperationResourceCount: () => active,
      persistTransferOperationLedger: async () => {}, settleTransferOperation: async () => {},
      markTransferOperationUnknown: () => { row.outcomeUnknown = true; },
      hostOperationLease: { run: (_input, work) => work(),
        runPendingTransfer: (_key, _input, work, admit) => { admit(); return work(); },
        resolvePendingTransfer: async () => { releases++; } } };
    vm.runInNewContext(slice('async function withFileResourceLeases(', '\nfunction remoteResourceServer('), box);
    const error = Object.assign(Error('refused'), { apiData: { notPublished: true, createOnlyRefusal: sameProof ? proof : { ...proof } } });
    await assert.rejects(context.run({ operationId: 'op' }, () => box.withFileResourceLeases(
      [{ hostProjectPath: '/project', resources: [{ server: 'worker:22', target: '/project/file', access: 'write' }] }],
      async () => { throw error; })), /refused/);
    assert.equal(releases, expectedRelease ? 1 : 0);
    assert.equal(Boolean(row.outcomeUnknown), !expectedRelease);
    assert.equal(row.resourceLeaseKeys.length, expectedRelease ? 0 : 1);
  }
});

test('a failed foreground read releases its lease only with an authoritative SSH exit', async () => {
  for (const [code, signal, readOnly, expectedReleased] of [[1, null, true, true], [254, null, true, true],
    [255, null, true, false], [null, 'SIGTERM', true, false], [1, null, false, false]]) {
    const context = new AsyncLocalStorage(), row = { resourceLeaseKeys: [], origin: { localPath: 'C:/project' } };
    const leases = new Set(); let resources = 0, child;
    const box = { require, Buffer, crypto, path, setTimeout, clearTimeout, remoteBatchTransport: null,
      currentApiRequestContext: () => undefined, transferContext: context, getSshArgs: () => [],
      transferErrorLog: () => ({ receive() {}, text: () => 'INVENTORY_ROOT_UNAVAILABLE' }),
      spawn: () => { child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        child.stdin = new EventEmitter(); child.stdin.end = () => {}; return child; },
      watchTransferProcess: proc => { resources++; proc.once('close', () => resources--); return { receive() {} }; },
      transferOperationLedger: new Map([['read', row]]), persistTransferOperationLedger: async () => {},
      transferOperationResourceCount: () => resources, settleTransferOperation: async () => {},
      markTransferOperationUnknown: () => { row.outcomeUnknown = true; },
      hostOperationLease: { run: async (_input, work) => work(),
        runPendingTransfer: async (key, _input, work, admit) => { leases.add(key); admit(); return { value: await work() }; },
        resolvePendingTransfer: async key => { leases.delete(key); } } };
    vm.runInNewContext(slice('async function runRemoteBatchSsh(', '\nfunction ') +
      slice('async function withFileResourceLeases(', '\nfunction remoteResourceServer(') +
      '\nthis.run=withFileResourceLeases; this.ssh=runRemoteBatchSsh;', box);
    const call = context.run({ operationId: 'read' }, () => box.run([{ hostProjectPath: '/project',
      resources: [{ server: 'worker:22', target: '/project/runtime/agent.py', access: readOnly ? 'read' : 'write' }] }],
      () => box.ssh({ host: 'worker' }, 'foreground-command', ['agent.py'], 1000,
        { remoteMutation: !readOnly, stage: 'metadata' })));
    const rejection = assert.rejects(call, /INVENTORY_ROOT_UNAVAILABLE/);
    await new Promise(setImmediate); child.emit('close', code, signal); await rejection;
    assert.equal(leases.size, expectedReleased ? 0 : 1, `${code}/${signal}/${readOnly}`);
    assert.equal(row.resourceLeaseKeys.length, leases.size);
    assert.equal(Boolean(row.outcomeUnknown), !expectedReleased);
  }
});

test('unscoped and managed inventories require the exact foreground SSH exit before releasing the read', async () => {
  for (const [code, exitCode, signal, killed, expected] of [
    [1, 1, null, false, true], [254, 254, null, false, true], [255, 255, null, false, false],
    [1, 1, 'SIGTERM', false, false], [1, 1, null, true, false], [1, null, null, false, false],
    [1, 2, null, false, false], ['ENOENT', null, null, false, false],
  ]) {
    const context = new AsyncLocalStorage(), row = { resourceLeaseKeys: [] };
    let resources = 0, releases = 0;
    const box = { crypto, path, Buffer, transferContext: context, currentApiRequestContext: () => undefined,
      directSyncTarget: value => value, projectInventoryScript: () => 'inventory', shellQuote: String,
      remoteResourceServer: () => 'worker:22', transferTimeoutMs: () => 120000,
      fileResourceInput: (actionType, _root, _paths, server, access) => ({ actionType, resources: [{ server, access }] }),
      transferOperationLedger: new Map([['op', row]]), transferOperationResourceCount: () => resources,
      persistTransferOperationLedger: async () => {}, settleTransferOperation: async () => {},
      markTransferOperationUnknown: () => { row.outcomeUnknown = true; },
      hostOperationLease: { run: (_input, work) => work(),
        runPendingTransfer: (_key, _input, work, admit) => { admit(); return work(); },
        resolvePendingTransfer: async () => { releases++; } },
      getSshArgs: () => [], classifySftpFailure: error => error,
      watchTransferProcess: child => { resources++; child.once('close', () => resources--); return { receive() {} }; },
      execFile: (_file, _args, _options, callback) => {
        const child = new EventEmitter();
        child.once('close', () => callback(Object.assign(Error('failed'), { code, signal }), '', 'same stderr'));
        setImmediate(() => { Object.assign(child, { exitCode, signalCode: signal, killed }); child.emit('close', exitCode, signal); });
        return child;
      } };
    vm.runInNewContext(slice('async function projectInventory(', 'async function projectFileStats(') +
      slice('async function readRemoteCodeManifest(', 'async function inspectRemoteManagedFiles(') +
      slice('async function withFileResourceLeases(', '\nfunction remoteResourceServer(') +
      slice('async function runSsh(', '\nasync function handleSavedDocument('), box);
    const target = { host: 'worker', remotePath: '/project' };
    for (const managedCodeManifest of [false, true]) {
      row.resourceLeaseKeys = []; row.outcomeUnknown = false; releases = 0;
      await assert.rejects(context.run({ operationId: 'op', metadataOwner: { instanceId: 'current', receipt: row } },
        () => box.projectInventory({ source: target, managedCodeManifest })), /same stderr/);
      assert.equal(releases, expected ? 1 : 0);
      assert.equal(row.resourceLeaseKeys.length, expected ? 0 : 1);
      assert.equal(row.outcomeUnknown, !expected);
    }
    await assert.rejects(box.runSsh(target, 'other command', 120000), error => !error.remoteReadExited);
  }
});

test('managed manifest exit before stdio close leaves the original read pending and late close settles only its lease', async () => {
  const context = new AsyncLocalStorage(), original = { resourceLeaseKeys: [] }, newer = { resourceLeaseKeys: [] };
  const ledger = new Map([['original', original], ['newer', newer]]);
  const children = new Map(), releases = [], finished = [];
  const box = { path, crypto, transferContext: context, transferOperationLedger: ledger,
    currentApiRequestContext: () => undefined, directSyncTarget: value => value,
    remoteResourceServer: () => 'worker:22', shellQuote: String,
    fileResourceInput: (actionType, _root, _paths, server, access) => ({ actionType, resources: [{ server, access }] }),
    transferOperationResourceCount: id => Number(children.has(id)),
    persistTransferOperationLedger: async () => {}, settleTransferOperation: async () => {},
    hostOperationLease: { run: (_input, work) => work(),
      runPendingTransfer: (_key, _input, work, admit) => { admit(); return work(); },
      resolvePendingTransfer: async key => { releases.push(key); } },
    getSshArgs: () => [], classifySftpFailure: error => error,
    watchTransferProcess: () => ({ receive() {} }),
    execFile: (_file, _args, _options, callback) => {
      const id = context.getStore().operationId, child = new EventEmitter();
      assert.ok(!children.has(id), 'must not launch a replay of an existing request');
      children.set(id, child);
      child.once('close', () => {
        children.delete(id);
        callback(Object.assign(Error('manifest read failed'), { code: 74 }), '', 'manifest read failed');
      });
      return child;
    } };
  vm.runInNewContext(slice('async function projectInventory(', 'async function projectFileStats(') +
    slice('async function readRemoteCodeManifest(', 'async function inspectRemoteManagedFiles(') +
    slice('async function withFileResourceLeases(', '\nfunction remoteResourceServer(') +
    slice('async function runSsh(', '\nasync function handleSavedDocument('), box);
  const read = (id, row) => context.run({ operationId: id, metadataOwner: { instanceId: 'current', receipt: row } },
    () => box.projectInventory({ source: { host: 'worker', remotePath: '/project' }, managedCodeManifest: true }));
  const observe = id => read(id, ledger.get(id)).then(
    () => assert.fail('manifest error cannot settle as success'),
    error => { assert.equal(error.message, 'manifest read failed'); finished.push(id); },
  );
  const oldResult = observe('original');
  await new Promise(setImmediate);
  const child = children.get('original');
  const [oldKey] = original.resourceLeaseKeys;
  assert.ok(oldKey.startsWith('transfer:original:'));
  child.exitCode = 74;
  child.emit('exit', 74, null);
  await new Promise(setImmediate);
  assert.deepEqual(finished, []);
  assert.deepEqual(releases, []);
  assert.deepEqual(Array.from(original.resourceLeaseKeys), [oldKey]);
  await assert.rejects(read('original', { resourceLeaseKeys: [] }), /身份已变化/);
  assert.equal(children.get('original'), child);
  const newResult = observe('newer');
  await new Promise(setImmediate);
  const [newKey] = newer.resourceLeaseKeys;
  assert.ok(newKey.startsWith('transfer:newer:'));
  child.emit('close', 74, null);
  await oldResult;
  assert.deepEqual(finished, ['original']);
  assert.deepEqual(releases, [oldKey]);
  assert.deepEqual(Array.from(newer.resourceLeaseKeys), [newKey]);
  const newChild = children.get('newer');
  newChild.exitCode = 74;
  newChild.emit('close', 74, null);
  await newResult;
  assert.deepEqual(releases, [oldKey, newKey]);
});

test('only managed inventory uses non-interactive no-stdin SSH and fails closed on unsafe manifests', async () => {
  const target = { host: 'worker', remotePath: '/project' };
  const modern = "/project/simple_cluster/code_sync_manifest.json";
  const legacy = "/project/zlk_cluster/code_sync_manifest.json";
  const calls = [];
  let entries = {}, transportFailure = false;
  const box = {
    directSyncTarget: value => value, shellQuote: value => "'" + value + "'",
    isSafeRemoteManagedPath: value => value === 'input',
    withFileResourceLeases: (_inputs, work) => work(), fileResourceInput: () => {},
    remoteResourceServer: () => 'worker:22', currentApiRequestContext: () => undefined,
    getSshArgs: (sftp, command) => ['--', sftp.host, command],
    classifySftpFailure: error => error, watchTransferProcess: () => ({ receive() {} }),
    execFile: (program, args, options, callback) => {
      const command = args.at(-1);
      calls.push({ program, args, options });
      const ssh = new EventEmitter();
      const manifest = [modern, legacy].find(file => command.includes("'" + file + "'"));
      let stdout = 'other response', stderr = '', code = 0;
      if (manifest) {
        const quoted = "'" + manifest + "'";
        assert.ok(command.indexOf('[ -L ' + quoted + ' ]; then exit 74') >= 0);
        assert.ok(command.includes('elif [ -e ' + quoted + ' ]; then [ -f ' + quoted + ' ] || exit 74;'));
        assert.ok(command.indexOf('[ -f ' + quoted + ' ]') < command.indexOf('cat -- ' + quoted));
        const entry = entries[manifest];
        if (transportFailure) { code = 255; stderr = 'connection lost'; }
        else if (entry === undefined) stdout = 'ABSENT\n';
        else if (entry === 'regular') stdout = 'PRESENT\n{"files":{"input":{}}}';
        else { code = 74; stderr = entry; }
      }
      setImmediate(() => {
        ssh.exitCode = code;
        callback(code ? Object.assign(Error(stderr), { code }) : null, stdout, stderr);
      });
      return ssh;
    }
  };
  vm.runInNewContext(slice('async function projectInventory(', 'async function projectFileStats(') +
    slice('async function readRemoteCodeManifest(', 'async function inspectRemoteManagedFiles(') +
    slice('async function runSsh(', '\nasync function handleSavedDocument('), box);
  const read = () => box.projectInventory({ source: target, managedCodeManifest: true });
  entries = { [modern]: 'regular' };
  assert.deepEqual(Object.keys((await read()).managedCodeManifest), ['input']);
  assert.equal(calls.length, 1);
  assert.deepEqual(Array.from(calls[0].args.slice(0, 5)), ['-n', '-o', 'BatchMode=yes', '--', 'worker']);
  assert.equal(calls[0].program, 'ssh');
  assert.equal(calls[0].options.timeout, 0);
  entries = { [legacy]: 'regular' };
  assert.deepEqual(Object.keys((await read()).managedCodeManifest), ['input']);
  entries = {};
  assert.equal((await read()).managedCodeManifest, null);
  for (const kind of ['FIFO', 'device', 'directory', 'symlink']) {
    entries = { [modern]: kind, [legacy]: 'regular' };
    const count = calls.length;
    await assert.rejects(read(), error => error.message === kind && error.remoteReadExited === true);
    assert.equal(calls.length, count + 1, 'unsafe modern manifest must not fall back');
  }
  transportFailure = true;
  await assert.rejects(read(), error => /connection lost/.test(error.message) && !error.remoteReadExited);
  transportFailure = false;
  entries = { [modern]: 'regular' };
  await box.readRemoteCodeManifest(target);
  assert.deepEqual(Array.from(calls.at(-1).args.slice(0, 2)), ['--', 'worker']);
  await box.runSsh(target, 'other command', 120000, { foregroundRead: true });
  assert.deepEqual(Array.from(calls.at(-1).args), ['--', 'worker', 'other command']);
});

function metadataApi() {
  const Module = require('node:module'), original = Module._load;
  const fakeLease = { run: async (_input, work) => work(),
    runPendingTransfer: async (_key, _input, work, admit) => { admit(); return { value: await work() }; },
    resolvePendingTransfer: async () => {} };
  Module._load = function(name, ...args) {
    if (name === 'fs' && args[0]?.filename === path.join(__dirname, '../extension.js')) return {
      ...fs, readFileSync(file, ...options) {
        if (path.basename(file) === 'servers.json') return '{"version":1,"servers":[]}';
        return fs.readFileSync(file, ...options);
      } };
    if (name === 'vscode') return { TreeItem: class {}, ProgressLocation: { Notification: 1 },
      workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
      window: { withProgress: (_options, work) => work({ report() {} }) } };
    if (name === './host-operation-lease.js') return { ...original.call(this, name, ...args), HostOperationLeaseManager: class { constructor() { return fakeLease; } } };
    return original.call(this, name, ...args);
  };
  try { return require('../extension.js').__test; } finally { Module._load = original; }
}

test('metadata failures retain the consuming project and complete endpoint identity', async () => {
  const api = metadataApi(), values = new Map();
  api.setTransferSettlementTestContext({ instanceId: 'metadata-failure', globalState: {
    get: (key, fallback) => values.get(key) || fallback, update: async (key, value) => { values.set(key, structuredClone(value)); } } });
  api.setRemoteBatchTransport(async () => { throw Error('connection lost'); });
  const endpoint = { id: 'worker', host: 'worker', username: 'owner', port: 22, remotePath: '/project/runtime' };
  try {
    await assert.rejects(api.createLocalApiMethods()['sync.projectInventory']({ consumerRoot: 'C:/project',
      source: endpoint, scopePaths: ['agent.py'], metadataOnly: true }), /connection lost/);
    const row = values.get('simple-sftp-transfer-settlement.v1')[0];
    assert.equal(row.origin.consumerRoot, 'C:/project');
    assert.deepEqual(row.origin.targets, [endpoint]);
    assert.equal(row.recoveryContext.params.consumerRoot, 'C:/project');
    assert.equal(row.status, 'outcomeUnknown');
    values.clear();
    api.setTransferSettlementTestContext({ instanceId: 'known-read-exit', globalState: {
      get: (key, fallback) => values.get(key) || fallback, update: async (key, value) => { values.set(key, structuredClone(value)); } } });
    api.setRemoteBatchTransport(async () => { throw Object.assign(Error('INVENTORY_ROOT_UNAVAILABLE'), { remoteReadExited: true }); });
    await assert.rejects(api.createLocalApiMethods()['sync.projectInventory']({ consumerRoot: 'C:/project',
      source: endpoint, scopePaths: ['agent.py'], metadataOnly: true }), /INVENTORY_ROOT_UNAVAILABLE/);
    // No list call or second observation may be needed to finish this read.
    assert.equal(values.get('simple-sftp-transfer-settlement.v1')[0].status, 'settled');
    const state = await api.listTransferOperationState();
    assert.equal(state.operations.length, 0);
    assert.equal(state.settledOperations.length, 1);
    assert.deepEqual(values.get('simple-sftp-transfer-settlement.v1')[0].resourceLeaseKeys || [], []);
    values.clear();
    api.setTransferSettlementTestContext({ instanceId: 'read-before-upload', globalState: {
      get: (key, fallback) => values.get(key) || fallback, update: async (key, value) => {
        if (value.some(row => row.status === 'settled')) await new Promise(resolve => setImmediate(resolve));
        values.set(key, structuredClone(value));
      } } });
    api.setRemoteBatchTransport(async () => JSON.stringify({ files: {} }));
    await api.createLocalApiMethods()['sync.projectInventory']({ consumerRoot: 'C:/project',
      source: endpoint, scopePaths: ['agent.py'], metadataOnly: true });
    const prior = values.get('simple-sftp-transfer-settlement.v1')[0];
    assert.equal(prior.status, 'settled');
    assert.deepEqual(prior.resourceLeaseKeys, []);
    await api.beginTransferOperation('upload', 'read-before-upload', true, '9'.repeat(64), undefined,
      { resources: prior.transferScope.resources.map(item => ({ ...item, access: 'write' })) });
    await api.finishTransferOperation('upload');
  } finally { api.setRemoteBatchTransport(null); }
});

test('a metadata request cannot attach to an old read, a writer or a different instance', async () => {
  const api = metadataApi(), method = 'sync.projectInventory';
  const original = ['read', 'write', 'done'].map(id => ({
    operationId: id, operationInstanceId: 'old', status: id === 'done' ? 'settled' : 'outcomeUnknown',
    ...(id === 'done' ? { settledAt: new Date().toISOString() } : { resourceLeaseKeys: ['transfer:' + id + ':' + crypto.randomUUID()] }),
    origin: { method: id === 'write' ? 'upload.files' : method, consumerRoot: 'C:/other' },
    remoteMutation: id === 'write', requestKey: 'c'.repeat(64),
  }));
  let writes = 0, calls = 0;
  api.setTransferSettlementTestContext({ instanceId: 'current', globalState: {
    get: () => structuredClone(original), update: async () => { writes++; } } });
  api.setRemoteBatchTransport(async () => { calls++; return '{"files":{}}'; });
  const read = api.createLocalApiMethods()[method];
  const args = { source: { host: 'fixture.invalid', username: 'owner', remotePath: '/project' },
    consumerRoot: 'C:/project', scopePaths: ['file'], _operationInstanceId: 'current' };
  try {
    for (const row of original)
      await assert.rejects(read({ ...args, _operationId: row.operationId }), /请求身份已使用/);
    await assert.rejects(read({ ...args, _operationId: 'fresh', _operationInstanceId: 'old' }), /实例已变化/);
    assert.equal(calls, 0);
    assert.equal(writes, 0);
    assert.deepEqual(api.listActiveTransfers(), []);
    const state = await api.listTransferOperationState();
    assert.deepEqual(state.operations.map(item => item.operationId), ['read', 'write']);
    assert.deepEqual(state.settledOperations.map(item => item.operationId), ['done']);
  } finally { api.setRemoteBatchTransport(null); }
});

test('a waiting inventory owns its ID before receiving a file lease', async () => {
  const api = metadataApi(), read = api.createLocalApiMethods()['sync.projectInventory'];
  api.setTransferSettlementTestContext({ instanceId: 'current' });
  const args = { source: { host: 'fixture.invalid', username: 'owner', remotePath: '/project' },
    consumerRoot: 'C:/project', scopePaths: ['file'], _operationInstanceId: 'current' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  api.setRemoteBatchTransport(async (_target, _command, paths) => {
    calls.push(paths[0]);
    if (paths[0] === 'first') await gate;
    return '{"files":{}}';
  });
  const first = read({ ...args, _operationId: 'first', scopePaths: ['first'] });
  const waiting = read({ ...args, _operationId: 'waiting' });
  try {
    await new Promise(setImmediate);
    assert.ok(api.listActiveTransfers().some(item => item.operationId === 'waiting' && item.capacityState === 'queued'));
    await assert.rejects(read({ ...args, _operationId: 'waiting', consumerRoot: 'C:/other',
      scopePaths: ['duplicate'], metadataOnly: true }), /请求身份已使用/);
  } finally {
    release();
    try { await Promise.all([first, waiting]); } finally { api.setRemoteBatchTransport(null); }
  }
  assert.deepEqual(calls, ['first', 'file']);
  const state = await api.listTransferOperationState();
  assert.deepEqual(state.settledOperations.map(item => item.operationId).sort(), ['first', 'waiting']);
});

test('only a nested read on the originating controller can share the current receipt', async () => {
  const context = new AsyncLocalStorage(), ledger = new Map();
  let calls = 0, starts = 0, finishes = 0;
  const box = { crypto, path, transferContext: context, transferOperationLedger: ledger,
    extensionContext: { globalState: {} }, currentTransferApiInstanceId: () => 'current',
    beginTransferOperation: async (id, instance) => {
      assert.equal(instance, 'current'); starts++; ledger.set(id, { operationId: id, resourceLeaseKeys: [] });
    },
    finishTransferOperation: async () => { finishes++; }, persistTransferOperationLedger: async () => {},
    settleTransferOperation: async () => {}, hostOperationLease: { run: (_input, work) => work(),
      runPendingTransfer: async (_key, _input, work, admit) => { admit(); return { value: await work() }; },
      resolvePendingTransfer: async () => {} } };
  vm.runInNewContext(slice('async function withFileResourceLeases(', '\nfunction remoteResourceServer('), box);
  const controller = { operationId: 'current-read', metadataOwner: { instanceId: 'current' } };
  const inputs = [{ actionType: '读取项目清单', hostProjectPath: '/project',
    resources: [{ server: 'worker:22', target: '/project/file', access: 'read' }] }];
  const read = () => box.withFileResourceLeases(inputs, () => ++calls);
  await context.run(controller, () => box.withFileResourceLeases(inputs, read));
  assert.equal(calls, 1); assert.equal(starts, 1); assert.equal(finishes, 1);
  const receipt = ledger.get(controller.operationId);
  assert.deepEqual(Array.from(receipt.resourceLeaseKeys), []);
  await assert.rejects(context.run({ operationId: controller.operationId, metadataOwner: { instanceId: 'current' } }, read), /身份已变化/);
  assert.equal(calls, 1);
  assert.equal(ledger.get(controller.operationId), receipt);
});
