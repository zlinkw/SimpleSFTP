const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
const slice = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));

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

test('metadata failures retain the consuming project and complete endpoint identity', async () => {
  const Module = require('node:module'), original = Module._load, values = new Map();
  const fakeLease = { run: async (_input, work) => work(),
    runPendingTransfer: async (_key, _input, work, admit) => { admit(); return { value: await work() }; },
    resolvePendingTransfer: async () => {} };
  Module._load = function(name, ...args) {
    if (name === 'vscode') return { TreeItem: class {}, ProgressLocation: { Notification: 1 },
      workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
      window: { withProgress: (_options, work) => work({ report() {} }) } };
    if (name === './host-operation-lease.js') return { ...original.call(this, name, ...args), HostOperationLeaseManager: class { constructor() { return fakeLease; } } };
    return original.call(this, name, ...args);
  };
  let api;
  try { api = require('../extension.js').__test; } finally { Module._load = original; }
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
    const state = await api.listTransferOperationState();
    assert.equal(state.operations.length, 0);
    assert.equal(state.settledOperations.length, 1);
    assert.deepEqual(values.get('simple-sftp-transfer-settlement.v1')[0].resourceLeaseKeys || [], []);
  } finally { api.setRemoteBatchTransport(null); }
});
