const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HostOperationLeaseManager, HostOperationLeaseConflictError, HostOperationLeaseLostError } = require('../host-operation-lease');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-lease-evidence-'));
  const leasePath = path.join(root, 'host-operation-lease.json');
  const manager = (windowId, extra = {}) => new HostOperationLeaseManager({leasePath, windowId, heartbeatMs:0, ttlMs:30000, ...extra});
  const input = (target='D:/project/plans/a.yaml', server='local', project='D:/project') => ({
    pluginId:'simple-local.test', workspaceUri:'file:///D:/project', hostProjectPath:project,
    actionType:'write', actionLabel:'写入目标', resources:[{server, project, target}],
  });
  return {root,leasePath,manager,input}; // Retain isolated evidence; never delete arbitrary fixture paths.
}
test('different targets, projects and Workers proceed in parallel across windows', async()=>{
  const f=fixture(), a=f.manager('a'), b=f.manager('b');
  const held=await a.acquire(f.input());
  const others=await Promise.all([
    b.acquire(f.input('D:/project/plans/b.yaml')),
    b.acquire(f.input('D:/other/a.yaml','local','D:/other')),
    b.acquire(f.input('/project/a','worker:22','/project')),
  ]);
  await held.assertHeld(); await Promise.all(others.map(h=>h.release())); await held.release();
});
test('same file and parent/child directory conflict; sibling-prefix is independent', async()=>{
  const f=fixture();const held=await f.manager('a').acquire(f.input('D:/project/output'));
  for (const target of ['d:/PROJECT/output','D:/project/output/metric.csv','D:/project']) {
    await assert.rejects(f.manager('b').acquire(f.input(target)),HostOperationLeaseConflictError);
  }
  const sibling=await f.manager('b').acquire(f.input('D:/project/output-other'));await sibling.release();await held.release();
});
test('pending cleanup survives owner loss and conflicts only on overlapping paths until resolved',async()=>{
  const f=fixture(), owner=f.manager('cleanup-owner',{processId:1234}), next=f.manager('next',{ownerAlive:()=>false});
  await owner.reservePendingCleanup('operation:0',f.input('D:/project/output'));
  for(const target of ['D:/project/output','D:/project/output/result','D:/project'])
    await assert.rejects(next.acquire(f.input(target)),HostOperationLeaseConflictError);
  const sibling=await next.acquire(f.input('D:/project/other'));await sibling.release();
  await assert.rejects(next.reservePendingCleanup('operation:0',f.input('D:/project/output')),/重复执行/);
  await next.resolvePendingCleanup('operation:0');
  const released=await next.acquire(f.input('D:/project/output'));await released.release();
  const transfer=await next.acquire(f.input('D:/project/output/file'));
  await assert.rejects(owner.reservePendingCleanup('operation:1',f.input('D:/project/output')),HostOperationLeaseConflictError);
  await transfer.release();
});
test('transfer settlement cannot release cleanup or another transfer identity',async()=>{
  const f=fixture(), owner=f.manager('owner'), next=f.manager('next');
  const operation='op-a', key='transfer:op-a:12345678-1234-4123-8123-123456789abc';
  const cleanup='cleanup-request:batch';
  const cleanupShapedLikeTransfer='transfer:op-a:12345678-1234-4123-8123-123456789abd';
  await owner.reservePendingCleanup(cleanup,f.input('D:/project/cleanup'));
  await owner.reservePendingCleanup(cleanupShapedLikeTransfer,f.input('D:/project/other-cleanup'));
  await owner.reservePendingTransfer(key,f.input('D:/project/upload'));
  await assert.rejects(owner.resolvePendingTransfer(cleanup,operation),/身份不匹配/);
  await assert.rejects(owner.resolvePendingTransfer(cleanupShapedLikeTransfer,operation),/类型或身份不匹配/);
  await assert.rejects(owner.resolvePendingTransfer(key,'op-b'),/身份不匹配/);
  await assert.rejects(next.acquire(f.input('D:/project/cleanup')),HostOperationLeaseConflictError);
  await assert.rejects(next.acquire(f.input('D:/project/other-cleanup')),HostOperationLeaseConflictError);
  await assert.rejects(next.acquire(f.input('D:/project/upload')),HostOperationLeaseConflictError);
  await owner.resolvePendingTransfer(key,operation); await owner.resolvePendingTransfer(key,operation);
  const upload=await next.acquire(f.input('D:/project/upload'));await upload.release();
  await assert.rejects(next.acquire(f.input('D:/project/cleanup')),HostOperationLeaseConflictError);
  await owner.resolvePendingCleanup(cleanup);
  await owner.resolvePendingCleanup(cleanupShapedLikeTransfer);
});
async function releasedInventoryFixture() {
  const f = fixture(), crypto = require('node:crypto');
  const operationId = 'sftp-inventory', key = 'transfer:' + operationId + ':' + crypto.randomUUID();
  const windowId = os.hostname() + ':' + process.pid + ':' + crypto.randomUUID();
  const owner = f.manager(windowId), observer = f.manager('observer');
  const receipt = { operationId, operationInstanceId: process.pid + ':2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:01.000Z', resourceLeaseKeys: [key] };
  const input = f.input('/fixture/code.py', 'worker:22', '/fixture');
  input.actionType = '读取项目清单';
  input.resources[0].access = 'read';
  const { resourceFile: file } = await owner.reservePendingTransfer(key, input);
  const active = fs.readFileSync(file, 'utf8');
  await assert.rejects(observer.assertPendingTransferReleased(key, receipt), /释放记录/);
  await owner.resolvePendingTransfer(key, operationId);
  return { key, file, receipt, observer, active, released: fs.readFileSync(file, 'utf8') };
}

test('released inventory evidence requires the original key, generation and both durable slots without writing', async () => {
  const { key, file, receipt, observer, released } = await releasedInventoryFixture();
  const observe = overrides => observer.assertPendingTransferReleased(key, { ...receipt, ...overrides });
  const before = fs.readdirSync(observer.directory).sort().map(name => [name, fs.readFileSync(path.join(observer.directory, name))]);
  assert.equal(await observe(), true);
  await assert.rejects(observe({ operationId: 'sftp-other' }), /不匹配/);
  await assert.rejects(observe({ resourceLeaseKeys: [] }), /不匹配/);
  await assert.rejects(observe({ resourceLeaseKeys: [key, key] }), /不匹配/);
  await assert.rejects(observe({ operationInstanceId: (process.pid + 1) + ':2026-01-01T00:00:00.000Z' }), /持有窗口/);
  await assert.rejects(observe({ operationInstanceId: process.pid + ':2026-01-01T00:00:02.000Z' }), /启动时间/);
  await assert.rejects(observe({ startedAt: '9999-01-01T00:00:00.000Z' }), /释放记录/);
  const unknown = 'transfer:' + receipt.operationId + ':' + require('node:crypto').randomUUID();
  await assert.rejects(observer.assertPendingTransferReleased(unknown, { ...receipt, resourceLeaseKeys: [unknown] }), { code: 'ENOENT' });
  for (const suffix of ['', '.ownership']) {
    const partial = fixture().manager('single-slot');
    fs.mkdirSync(partial.directory);
    fs.writeFileSync(path.join(partial.directory, path.basename(file) + suffix), released, 'utf8');
    await assert.rejects(partial.assertPendingTransferReleased(key, receipt), { code: 'ENOENT' });
  }
  assert.deepEqual(fs.readdirSync(observer.directory).sort().map(name => [name, fs.readFileSync(path.join(observer.directory, name))]), before);
  assert.equal(fs.readFileSync(file + '.ownership', 'utf8'), released);
});

test('a partial release, different owner, missing key, corrupt record or either write slot denies release evidence', async () => {
  const { key, file, receipt, observer, active, released } = await releasedInventoryFixture();
  const observe = () => observer.assertPendingTransferReleased(key, receipt);
  for (const slot of [file, file + '.ownership']) {
    fs.writeFileSync(slot, active, 'utf8');
    await assert.rejects(observe(), /释放记录/);
    fs.writeFileSync(slot, released, 'utf8');
  }
  const record = JSON.parse(released);
  for (const change of [{ pendingCleanupKey: undefined }, { pendingCleanupKey: key + '-other' },
    { choosing: true }, { ticket: 1 }, { processId: process.pid + 1 }]) {
    for (const slot of [file, file + '.ownership']) fs.writeFileSync(slot, JSON.stringify({ ...record, ...change }), 'utf8');
    await assert.rejects(observe(), /释放记录/);
  }
  fs.writeFileSync(file, released, 'utf8');
  fs.writeFileSync(file + '.ownership', JSON.stringify({ ...record,
    windowId: os.hostname() + ':' + process.pid + ':' + require('node:crypto').randomUUID() }), 'utf8');
  await assert.rejects(observe(), /释放记录/);
  fs.writeFileSync(file + '.ownership', '{', 'utf8');
  await assert.rejects(observe(), SyntaxError);
  fs.writeFileSync(file + '.ownership', released, 'utf8');
  assert.equal(await observe(), true);
  fs.writeFileSync(file + '.writing', released, 'utf8');
  await assert.rejects(observe(), /未完成的写入/);
  const other = await releasedInventoryFixture();
  fs.writeFileSync(other.file + '.ownership.writing', other.released, 'utf8');
  await assert.rejects(other.observer.assertPendingTransferReleased(other.key, other.receipt), /未完成的写入/);
});

test('the released marker must stay unchanged during the read', async () => {
  const { key, file, receipt, observer, active } = await releasedInventoryFixture();
  const read = observer.readRegistry.bind(observer);
  observer.readRegistry = async (slot, ...args) => {
    const result = await read(slot, ...args);
    if (slot === file) fs.writeFileSync(file, active, 'utf8');
    return result;
  };
  await assert.rejects(observer.assertPendingTransferReleased(key, receipt), /核实期间发生变化/);
});

async function pendingInventoryFixture(resolved = false, remoteOnly = false) {
  const f = fixture(), crypto = require('node:crypto'), pid = 12345;
  const operationId = 'inventory-old', key = 'transfer:' + operationId + ':' + crypto.randomUUID();
  const owner = f.manager(os.hostname() + ':' + pid + ':' + crypto.randomUUID(),
    { processId: pid, now: () => Date.parse('2026-01-01T00:00:02.000Z') });
  const observer = f.manager('observer', { ownerAlive: () => true });
  const project = '/fixture', server = 'worker.example:2222', consumerRoot = 'C:/fixture';
  const target = { id: 'worker', host: 'alias', port: 2222, remotePath: project, projectBoundTarget: true,
    username: 'tester', sshBinding: { alias: 'alias', hostname: 'worker.example', user: 'tester', port: 2222,
      requestedUser: 'tester', requestedPort: 2222, authentication: [] } };
  const resources = ['one', 'two'].map(name => ({ server, path: project + '/' + name, access: 'read' }));
  const receipt = { operationId, operationInstanceId: pid + ':2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:01.000Z', status: 'outcomeUnknown', remoteMutation: false, resourceLeaseKeys: [key],
    origin: { method: 'sync.projectInventory', consumerRoot, targets: [target] },
    transferScope: { stage: ['file-operation', project, operationId], resources, readOnly: true } };
  if (remoteOnly) {
    delete receipt.origin.consumerRoot;
    receipt.recoveryContext = { method: 'sync.projectInventory',
      params: { source: { ...target, taskObservationRoot: project } } };
  }
  const { resourceFile: file } = await owner.reservePendingTransfer(key, {
    pluginId: 'simple-local.simple-sftp', workspaceUri: 'file://' + project, hostProjectPath: project,
    actionType: '读取项目清单', ...(remoteOnly ? {} : { consumerRoot }), resources: resources.map(item => ({
      server, project, target: item.path, access: 'read', ...(resolved ? { endpointResolved: true } : {}),
    })),
  });
  const slots = () => [file, file + '.ownership'].map(slot => fs.readFileSync(slot, 'utf8'));
  return { f, observer, owner, receipt, key, file, slots, writer: f.input(project + '/one/file', server, project) };
}

test('legacy server-only inventory must match both its original SSH scope and registration; an unregistered key never produces a release', async () => {
  const { receipt, observer, key, slots } = await pendingInventoryFixture(false, true);
  const original = slots(), exited = async () => {};
  const edited = structuredClone(receipt);
  edited.recoveryContext.params.source.id = 'other';
  await assert.rejects(observer.settleExitedInventory(key, edited, exited));
  assert.deepEqual(slots(), original);
  assert.equal(await observer.settleExitedInventory(key, receipt, exited), true);
  assert.equal(await observer.assertPendingTransferReleased(key, receipt), true);
  const testId = 'no-reservation';
  const next = 'transfer:' + testId + ':' + require('node:crypto').randomUUID();
  const pending = { ...receipt, operationId: testId, resourceLeaseKeys: [next],
    transferScope: { ...receipt.transferScope, stage: ['file-operation', '/fixture', testId] } };
  const file = path.join(observer.directory, require('node:crypto').createHash('sha256').update('cleanup:' + next).digest('hex') + '.json');
  await assert.rejects(observer.settleExitedInventory(next, pending, async () => { throw Error('busy'); }), /busy/);
  assert.equal(await observer.settleExitedInventory(next, pending, exited), 'no-registration');
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(file + '.ownership'), false);
  await assert.rejects(observer.assertPendingTransferReleased(next, pending), { code: 'ENOENT' });
  fs.writeFileSync(file + '.ownership', original[0], 'utf8');
  await assert.rejects(observer.settleExitedInventory(next, pending, exited), /缺少副本/);
  assert.equal(fs.readFileSync(file + '.ownership', 'utf8'), original[0]);
});

test('keyless remote inventories recover only the unique verified read key under admission', async () => {
  for (const status of ['outcomeUnknown', 'settled']) {
    const { observer, receipt, key, slots } = await pendingInventoryFixture(false, true);
    const row = { ...receipt, resourceLeaseKeys: [], status };
    if (status === 'settled') {
      row.settledAt = '2026-01-01T00:00:03.000Z';
      row.recovery = { kind: 'verified-read-transfer-exit', originalOutcome: 'outcomeUnknown', proofs: [] };
    }
    const pending = slots(), original = structuredClone(row), calls = [];
    const exit = async () => { assert.equal(observer.state.registry.ticket, 0); calls.push('exit'); };
    const available = candidate => {
      assert.ok(observer.state.registry.ticket > 0);
      assert.deepEqual(slots(), pending);
      calls.push(candidate);
      return candidate === key;
    };
    assert.deepEqual(await observer.settleExitedInventory(undefined, row, exit, available), { releasedReadKey: key });
    assert.deepEqual(calls, ['exit', key]);
    assert.deepEqual(row, original);
    const released = JSON.stringify({ ...JSON.parse(pending[0]), leases: [] });
    assert.deepEqual(slots(), [released, released]);
    assert.equal(await observer.assertPendingTransferReleased(key, receipt), true);
    assert.equal(await observer.settleExitedInventory(undefined, row, exit, () => assert.fail('empty slots do not hold a key')), 'no-key');
    assert.deepEqual(slots(), [released, released]);
  }
});

test('keyless inventory does not borrow a similar operation key or release without both proofs', async () => {
  const { observer, owner, receipt, key, slots } = await pendingInventoryFixture(false, true);
  const row = { ...receipt, resourceLeaseKeys: [] }, before = slots();
  const other = { ...row, operationId: 'inventory', transferScope: { ...row.transferScope, stage: ['file-operation', '/fixture', 'inventory'] } };
  const exit = async () => {};
  assert.equal(await observer.settleExitedInventory(undefined, other, exit, () => assert.fail('unrelated key')), 'no-key');
  await assert.rejects(owner.settleExitedInventory(undefined, row, exit, () => true));
  await assert.rejects(observer.settleExitedInventory(undefined, row, async () => false, () => true), /未证实/);
  await assert.rejects(observer.settleExitedInventory(undefined, row, async () => { throw Error('alive'); }, () => true), /alive/);
  assert.deepEqual(slots(), before);
  const visited = [];
  await assert.rejects(observer.settleExitedInventory(undefined, row, exit, candidate => { visited.push(candidate); return false; }));
  assert.deepEqual(visited, [key]);
  for (const available of [undefined, () => undefined, async () => true, () => { throw Error('key claimed'); }]) {
    await assert.rejects(observer.settleExitedInventory(undefined, row, exit, available));
    assert.deepEqual(slots(), before);
  }
});

test('keyless settlement rejects unproven recovery, identity, scope and divergent ownership copies', async () => {
  const { observer, receipt, file, slots } = await pendingInventoryFixture(false, true);
  const row = { ...receipt, resourceLeaseKeys: [] }, original = slots();
  const settled = { ...row, status: 'settled', settledAt: '2026-01-01T00:00:03.000Z',
    recovery: { kind: 'verified-read-transfer-exit', originalOutcome: 'outcomeUnknown', proofs: [] } };
  const settle = value => observer.settleExitedInventory(undefined, value, async () => {}, () => true);
  for (const value of [
    { ...row, status: 'running' }, { ...row, remoteMutation: true }, { ...settled, recovery: undefined },
    { ...settled, recovery: { ...settled.recovery, kind: 'verified-writer-exit' } },
    { ...settled, recovery: { ...settled.recovery, originalOutcome: 'running' } },
    { ...settled, recovery: { ...settled.recovery, proofs: [{ other: true }] } },
    { ...row, operationInstanceId: '23456:2026-01-01T00:00:00.000Z' },
    { ...row, origin: { ...row.origin, consumerRoot: 'C:/fixture' } },
    { ...row, transferScope: { ...row.transferScope, stage: ['file-operation', '/fixture', 'another'] } },
    { ...row, transferScope: { ...row.transferScope, resources: row.transferScope.resources.slice(0, 1) } },
  ]) {
    await assert.rejects(settle(value));
    assert.deepEqual(slots(), original);
  }
  const altered = JSON.parse(original[0]);
  altered.leases[0].resources[1].access = 'write';
  fs.writeFileSync(file + '.ownership', JSON.stringify(altered), 'utf8');
  const divergent = slots();
  await assert.rejects(settle(row));
  assert.deepEqual(slots(), divergent);
  fs.writeFileSync(file, JSON.stringify(altered), 'utf8');
  const write = slots();
  await assert.rejects(settle(row));
  assert.deepEqual(slots(), write);
});

test('two real pending reads for one keyless inventory cannot select each other for release', async () => {
  const { owner, observer, receipt, slots } = await pendingInventoryFixture(false, true);
  const second = 'transfer:' + receipt.operationId + ':' + require('node:crypto').randomUUID();
  const project = receipt.origin.targets[0].remotePath;
  const sibling = await owner.reservePendingTransfer(second, {
    pluginId: 'simple-local.simple-sftp', workspaceUri: 'file://' + project, hostProjectPath: project,
    actionType: '读取项目清单', resources: receipt.transferScope.resources.map(item => ({
      server: item.server, project, target: item.path, access: 'read',
    })),
  });
  const both = () => [...slots(), ...['', '.ownership'].map(suffix => fs.readFileSync(sibling.resourceFile + suffix, 'utf8'))];
  const before = both();
  await assert.rejects(observer.settleExitedInventory(undefined, { ...receipt, resourceLeaseKeys: [] }, async () => {}, () => true));
  assert.deepEqual(both(), before);
});

test('a proven exited inventory releases just its original read reservation under admission, for both endpoint shapes', async () => {
  for (const resolved of [false, true]) {
    const { f, observer, receipt, key, file, slots, writer } = await pendingInventoryFixture(resolved);
    const pending = slots(), competing = f.manager('writer', { ownerAlive: () => true });
    await assert.rejects(competing.acquire(writer), HostOperationLeaseConflictError);
    await assert.rejects(observer.assertPendingTransferReleased(key, receipt), /释放记录/);
    await assert.rejects(observer.settleExitedInventory(key, receipt, async () => { throw Error('still running'); }), /still running/);
    await assert.rejects(observer.settleExitedInventory(key, receipt, async () => false), /未证实/);
    assert.deepEqual(slots(), pending);
    const unchanged = structuredClone(receipt), calls = [];
    const exitProof = async () => {
      assert.equal(observer.state.registry.ticket, 0);
      assert.equal(observer.state.registry.choosing, false);
      calls.push('proof');
    };
    assert.equal(await observer.settleExitedInventory(key, receipt, exitProof), true);
    assert.deepEqual(calls, ['proof']); assert.deepEqual(receipt, unchanged);
    const expected = JSON.stringify({ ...JSON.parse(pending[0]), leases: [] });
    assert.deepEqual(slots(), [expected, expected]);
    assert.equal(await observer.assertPendingTransferReleased(key, receipt), true);
    const before = fs.statSync(file, { bigint: true });
    assert.equal(await observer.settleExitedInventory(key, receipt, exitProof), true);
    assert.deepEqual(calls, ['proof', 'proof']);
    assert.equal(fs.statSync(file, { bigint: true }).ino, before.ino);
    const acquired = await competing.acquire(writer);
    await acquired.release();
  }
});

test('exit proof alone cannot release another project, operation, instance, target or a write', async () => {
  const { receipt, observer, owner, key, file, slots } = await pendingInventoryFixture();
  const original = slots(), proof = async () => {};
  await assert.rejects(owner.settleExitedInventory(key, receipt, proof));
  for (const change of [
    r => r.operationId += '-other', r => r.operationInstanceId = '23456:2026-01-01T00:00:00.000Z',
    r => r.startedAt = '2026-01-01T00:00:03.000Z', r => r.resourceLeaseKeys.push(key),
    r => r.remoteMutation = true, r => r.status = 'running', r => r.origin.method = 'upload.files',
    r => r.origin.consumerRoot = 'C:/other', r => r.origin.targets.push(r.origin.targets[0]),
    r => r.origin.targets[0].sshBinding.hostname = 'other.example', r => r.origin.targets[0].remotePath = '/other',
    r => r.transferScope.stage[2] += '-other', r => r.transferScope.readOnly = false,
    r => r.transferScope.resources[0].access = 'write', r => r.transferScope.resources.pop(),
    r => r.transferScope.resources[1].path = '/fixture/two/extra',
  ]) {
    const altered = structuredClone(receipt); change(altered);
    await assert.rejects(observer.settleExitedInventory(key, altered, proof), change.toString());
    assert.deepEqual(slots(), original);
  }
  for (const change of [
    (l, row) => row.leases.push(l), l => l.pluginId = 'other', l => l.actionType = '上传文件',
    l => l.pendingCleanup = true, l => l.leaseId += '-other', l => l.resourceFile += '.other',
    l => l.processId++, l => l.windowId += '-other', l => l.heartbeatAt = '2025-12-31T23:59:59.999Z',
    l => l.resources[0].project = '/other', l => l.resources[0].server = 'other:2222',
    l => delete l.resources[0].access, l => l.resources.push(l.resources[0]),
    l => l.resources[0].endpointResolved = true,
  ]) {
    const row = JSON.parse(original[0]); change(row.leases[0], row);
    const altered = JSON.stringify(row);
    for (const slot of [file, file + '.ownership']) fs.writeFileSync(slot, altered, 'utf8');
    await assert.rejects(observer.settleExitedInventory(key, receipt, proof), change.toString());
    assert.deepEqual(slots(), [altered, altered]);
  }
});

async function postUploadInventoryFixture(host = '192.0.2.12') {
  const f = fixture(), crypto = require('node:crypto'), pid = 12345;
  const startedAt = '2026-01-01T00:00:01.000Z', settledAt = '2026-01-01T00:00:02.000Z';
  const operationId = 'sftp-' + pid + '-' + Date.parse(startedAt) + '-fixture';
  const key = 'transfer:' + operationId + ':' + crypto.randomUUID();
  const owner = f.manager(os.hostname() + ':' + pid + ':' + crypto.randomUUID(),
    { processId: pid, now: () => Date.parse('2026-01-01T00:00:03.000Z') });
  const observer = f.manager('observer', { ownerAlive: () => true });
  const project = '/fixture', consumerRoot = 'C:/fixture';
  const target = { host, port: 2222, remotePath: project, username: 'tester', id: 'worker' };
  const server = target.host + ':' + target.port;
  const files = [...new Set(['work-extra/config.yaml', 'code/main.py', 'code/main.py'])].sort();
  const digest = crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex');
  const receipt = { operationId, operationInstanceId: pid + ':2026-01-01T00:00:00.000Z', startedAt, settledAt,
    status: 'settled', remoteMutation: true, requestKey: 'a'.repeat(64), resourceLeaseKeys: [key],
    origin: { method: 'upload.files', consumerRoot, targets: [target] },
    transferScope: { stage: [server, project, 'upload-files:' + digest],
      resources: files.map(name => ({ server, path: project + '/' + name })) } };
  const input = { pluginId: 'simple-local.simple-sftp', workspaceUri: 'file://' + project,
    hostProjectPath: project, actionType: '读取项目清单', consumerRoot,
    resources: ['results', 'work'].map(name => ({ server, project, target: project + '/' + name, access: 'read' })) };
  const { resourceFile: file } = await owner.reservePendingTransfer(key, input);
  const slots = () => [file, file + '.ownership'].map(slot => fs.readFileSync(slot, 'utf8'));
  return { f, owner, observer, receipt, key, file, slots, input };
}

test('a later disjoint inventory under a settled upload releases only its own proven read registration', async () => {
  const { f, owner, observer, receipt, key, slots, input } = await postUploadInventoryFixture();
  const sibling = await owner.reservePendingTransfer('transfer:unrelated:' + require('node:crypto').randomUUID(),
    f.input('/fixture/other', input.resources[0].server, '/fixture'));
  const otherSlots = () => [sibling.resourceFile, sibling.resourceFile + '.ownership'].map(slot => fs.readFileSync(slot, 'utf8'));
  const before = slots(), unrelated = otherSlots(), original = structuredClone(receipt);
  let checks = 0;
  const exit = async () => {
    assert.equal(observer.state.registry.ticket, 0);
    assert.equal(observer.state.registry.choosing, false);
    checks++;
  };
  await assert.rejects(owner.settleExitedInventory(key, receipt, async () => {}));
  await assert.rejects(observer.settleExitedInventory(key, receipt, async () => { throw Error('still running'); }), /still running/);
  await assert.rejects(observer.settleExitedInventory(key, receipt, async () => false), /未证实/);
  assert.deepEqual(slots(), before);
  await assert.rejects(observer.assertPendingTransferReleased(key, receipt), /释放记录/);
  assert.equal(await observer.settleExitedInventory(key, receipt, exit), true);
  assert.equal(checks, 1);
  const released = JSON.stringify({ ...JSON.parse(before[0]), leases: [] });
  assert.deepEqual(slots(), [released, released]);
  assert.equal(await observer.assertPendingTransferReleased(key, receipt), true);
  // Empty slots prove release but do not identify the old operation as an inventory read.
  await assert.rejects(observer.settleExitedInventory(key, receipt, exit));
  assert.deepEqual(slots(), [released, released]);
  assert.deepEqual(otherSlots(), unrelated);
  assert.deepEqual(receipt, original);
});

test('a settled upload requires an exact original endpoint, manifest, generation and earlier final receipt', async () => {
  const { observer, receipt, key, slots } = await postUploadInventoryFixture();
  const before = slots();
  for (const change of [
    r => r.status = 'outcomeUnknown', r => r.remoteMutation = false, r => r.recovery = { kind: 'verified-writer-exit' },
    r => r.settledAt = '', r => r.settledAt = '2025-12-31T23:59:59.000Z',
    r => r.settledAt = '2026-01-01T00:00:03.000Z', r => r.settledAt = '2026-01-01T00:00:04.000Z',
    r => r.operationInstanceId = '23456:2026-01-01T00:00:00.000Z', r => r.resourceLeaseKeys.push(key),
    r => r.origin.method = 'upload.workspace', r => r.origin.consumerRoot = '', r => r.origin.consumerRoot = 'C:/other',
    r => r.origin.targets.push(r.origin.targets[0]), r => r.origin.targets[0].id = '', r => r.origin.targets[0].username = '',
    r => r.origin.targets[0].port++, r => r.origin.targets[0].remotePath = '/another',
    r => r.origin.targets[0].sshBinding = { hostname: r.origin.targets[0].host }, r => r.transferScope.readOnly = true,
    r => r.transferScope.stage[2] = 'upload-files:' + 'f'.repeat(64), r => r.transferScope.stage[1] = '/another',
    r => r.transferScope.resources[1].server = '192.0.2.13:2222', r => r.transferScope.resources[1].path = '/another/file',
    r => r.transferScope.resources[1].path = '/fixture/work-extra/changed.yaml',
  ]) {
    const altered = structuredClone(receipt); change(altered);
    await assert.rejects(observer.settleExitedInventory(key, altered, async () => {}), change.toString());
    assert.deepEqual(slots(), before);
  }
  const alias = await postUploadInventoryFixture('worker.example'), pending = alias.slots();
  await assert.rejects(alias.observer.settleExitedInventory(alias.key, alias.receipt, async () => {}));
  assert.deepEqual(alias.slots(), pending);
});

test('a settled upload cannot release overlapping reads, a write, mixed roots, or mismatched inventory copies', async () => {
  const { observer, receipt, file, key, slots } = await postUploadInventoryFixture();
  const original = slots()[0];
  for (const change of [
    l => l.actionType = l.actionLabel = '上传指定文件', l => l.resources[1].access = 'write',
    l => delete l.resources[1].access, l => l.resources[1].server = '192.0.2.13:2222',
    l => l.resources[1].project = '/another', l => l.resources[1].target = '/fixture-other/a',
    l => l.resources[1].target = '/fixture/work-extra/config.yaml', l => l.resources[1].target = '/fixture/work-extra',
    l => l.resources[1].target = '/fixture/code/main.py/nested', l => l.resources = [],
    (l, row) => row.leases.push(l), l => l.pendingCleanup = true,
  ]) {
    const row = JSON.parse(original); change(row.leases[0], row);
    const altered = JSON.stringify(row);
    for (const slot of [file, file + '.ownership']) fs.writeFileSync(slot, altered, 'utf8');
    await assert.rejects(observer.settleExitedInventory(key, receipt, async () => {}), change.toString());
    assert.deepEqual(slots(), [altered, altered]);
  }
  const otherRead = JSON.parse(original);
  otherRead.leases[0].resources[0].target = '/fixture/different-inventory';
  fs.writeFileSync(file, original, 'utf8');
  fs.writeFileSync(file + '.ownership', JSON.stringify(otherRead), 'utf8');
  const mismatched = slots();
  await assert.rejects(observer.settleExitedInventory(key, receipt, async () => {}));
  assert.deepEqual(slots(), mismatched);
});

test('a second reservation of the same operation also blocks post-upload inventory settlement', async () => {
  const { f, receipt, observer, owner, key, slots, input } = await postUploadInventoryFixture();
  const second = 'transfer:' + receipt.operationId + ':' + require('node:crypto').randomUUID();
  const extra = await owner.reservePendingTransfer(second, f.input('/fixture/other', input.resources[0].server, '/fixture'));
  const before = slots(), sibling = fs.readFileSync(extra.resourceFile, 'utf8');
  await assert.rejects(observer.settleExitedInventory(key, receipt, async () => {}));
  assert.deepEqual(slots(), before);
  assert.equal(fs.readFileSync(extra.resourceFile, 'utf8'), sibling);
});

test('a second reservation of the same operation prevents single-key inventory settlement', async () => {
  const { f, receipt, observer, owner, key, slots } = await pendingInventoryFixture();
  const second = 'transfer:' + receipt.operationId + ':' + require('node:crypto').randomUUID();
  const record = await owner.reservePendingTransfer(second, f.input('/fixture/other', 'worker.example:2222', '/fixture'));
  const original = slots(), sibling = fs.readFileSync(record.resourceFile, 'utf8');
  await assert.rejects(observer.settleExitedInventory(key, receipt, async () => {}), /身份/);
  assert.deepEqual(slots(), original);
  assert.equal(fs.readFileSync(record.resourceFile, 'utf8'), sibling);
});

test('a partial inventory release never becomes proof of exit and is not replayed', async () => {
  const { observer, key, receipt, file, slots, writer } = await pendingInventoryFixture();
  const [active] = slots(), released = JSON.stringify({ ...JSON.parse(active), leases: [] });
  const store = require('../state-store'), write = store.atomicWriteText, order = [];
  const settle = () => observer.settleExitedInventory(key, receipt, async () => {});
  store.atomicWriteText = async (slot, ...args) => {
    if (slot === file || slot === file + '.ownership') {
      assert.ok(observer.state.registry.ticket > 0); order.push(slot);
      if (slot === file) throw Error('commit interrupted');
    }
    return write(slot, ...args);
  };
  try { await assert.rejects(settle(), /commit interrupted/); }
  finally { store.atomicWriteText = write; }
  assert.deepEqual(order, [file + '.ownership', file]);
  assert.deepEqual(slots(), [active, released]);
  await assert.rejects(observer.assertPendingTransferReleased(key, receipt), /释放记录/);
  await assert.rejects(settle(), /释放记录/);
  await assert.rejects(observer.acquire(writer), HostOperationLeaseConflictError);
  assert.deepEqual(slots(), [active, released]);
  for (const suffix of ['.writing', '.ownership.writing']) {
    const f = await pendingInventoryFixture(), original = f.slots();
    fs.writeFileSync(f.file + suffix, original[0], 'utf8');
    await assert.rejects(f.observer.settleExitedInventory(f.key, f.receipt, async () => {}), /未完成的写入/);
    assert.deepEqual(f.slots(), original);
  }
});

test('shared reads coexist but conflict with a writer on the same range',async()=>{
  const f=fixture(), first=f.manager('first'), second=f.manager('second');
  const input=f.input('D:/project/output');input.resources[0].access='read';
  const a=await first.acquire(input), b=await second.acquire(input);
  await assert.rejects(second.acquire(f.input('D:/project/output/child')),HostOperationLeaseConflictError);
  await a.release();await b.release();
});
test('simultaneous conflicting claims admit exactly one writer',async()=>{
  const f=fixture();const result=await Promise.allSettled(['a','b','c'].map(id=>f.manager(id).acquire(f.input())));
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  for(const row of result)if(row.status==='fulfilled')await row.value.release();
});
test('same-window unrelated work is parallel; only genuine nested operations reenter',async()=>{
  const f=fixture(), a=f.manager('a'), other=f.manager('b');
  await a.run(f.input('D:/project/output'),async()=>{
    await a.run(f.input('D:/project/output/result.csv'),async()=>{
      await assert.rejects(other.acquire(f.input('D:/project/output')),HostOperationLeaseConflictError);
    });
    await assert.rejects(other.acquire(f.input('D:/project/output')),HostOperationLeaseConflictError);
  });
  const held=await a.acquire(f.input());
  await assert.rejects(a.acquire(f.input()),HostOperationLeaseConflictError);await held.release();
});
test('nested transfer phases borrow the enclosing pending range',async()=>{
  const f=fixture(),owner=f.manager('owner'),other=f.manager('other'),whole=f.input('D:/project/output'),child=f.input('D:/project/output/a.csv');
  whole.resources.push({server:'worker:22',project:'/project',target:'/project/output',access:'read'});
  child.resources.push({server:'worker:22',project:'/project',target:'/project/output/a.csv',access:'read'});
  await owner.run(whole,async()=>{
    await owner.runPendingTransfer('whole',whole,async()=>{
      await owner.run(child,async()=>{
        const nested=await owner.runPendingTransfer('child',child,async()=>42,()=>assert.fail('covered phase must borrow'));
        assert.equal(nested.borrowed,true);assert.equal(nested.value,42);
      });
      await assert.rejects(other.acquire(child),HostOperationLeaseConflictError);
      const independent=await other.acquire(f.input('D:/project/other'));await independent.release();
    },()=>{});
    await owner.resolvePendingCleanup('whole');
  });
});
test('read-only queries bypass writers and stop callbacks need no resource admission',async()=>{
  const f=fixture(), a=f.manager('a'), b=f.manager('b');const held=await a.acquire(f.input());
  assert.equal(await b.run({...f.input(),readOnly:true},async()=>42),42);await held.release();
});
test('continuous heartbeat preserves ownership beyond lease TTL and keeps UTF-8 labels',async()=>{
  const f=fixture(), a=f.manager('a',{ttlMs:120,heartbeatMs:20});const held=await a.acquire(f.input());
  await new Promise(r=>setTimeout(r,190));await held.assertHeld();
  const row=(await a.inspect()).records.find(r=>r.leaseId===held.record.leaseId);
  assert.equal(row.actionLabel,'写入目标');assert.ok(Date.parse(row.expiresAt)>Date.now());
  await assert.rejects(f.manager('b').acquire(f.input()),HostOperationLeaseConflictError);await held.release();
});
test('crash expiration permits replacement and a stale release cannot touch another owner',async()=>{
  const f=fixture();let now=Date.now();const a=f.manager('a',{ttlMs:100,now:()=>now}),b=f.manager('b',{now:()=>now});
  const stale=await a.acquire(f.input());now+=101;
  const held=await b.acquire(f.input());await assert.rejects(stale.assertHeld(),HostOperationLeaseLostError);
  await stale.release();await held.assertHeld();await held.release();
});
test('an injected proven-dead owner permits crash recovery without unreliable Windows probes',async()=>{
  const f=fixture();const stale=await f.manager('a',{processId:1234}).acquire(f.input());
  const held=await f.manager('b',{ownerAlive:row=>row.processId!==1234}).acquire(f.input());
  await stale.release();await held.assertHeld();await held.release();
});
test('active legacy global lease blocks upgrade and is preserved byte-for-byte',async()=>{
  const f=fixture();const text=JSON.stringify({schemaVersion:1,windowId:'old-window',expiresAt:new Date(Date.now()+30000).toISOString()});
  fs.writeFileSync(f.leasePath,text,'utf8');await assert.rejects(f.manager('new').acquire(f.input()),/重新加载.*窗口/);
  assert.equal(fs.readFileSync(f.leasePath,'utf8'),text);
});

test('read-only absence observation finds overlapping pending cleanup without treating transfers as cleanup',async()=>{
  const f=fixture(), owner=f.manager('cleanup-owner'), observer=f.manager('observer');
  assert.deepEqual(await observer.observePendingCleanups([f.input('D:/project/output')]),[false]);
  assert.equal(fs.existsSync(observer.directory),false,'read-only observation must not create the registry');
  await owner.reservePendingCleanup('operation:0',f.input('D:/project/output'));
  await owner.reservePendingTransfer('transfer:1',f.input('D:/project/other'));
  assert.deepEqual(await observer.observePendingCleanups([f.input('D:/project/output/file'),f.input('D:/project/other')]),[true,false]);
  assert.deepEqual(await observer.observePendingCleanups([f.input('D:/project/output/file')],true),[['operation:0']]);
  const pendingFile=path.join(observer.directory,require('node:crypto').createHash('sha256').update('cleanup:operation:0').digest('hex')+'.json');
  const pending=JSON.parse(fs.readFileSync(pendingFile,'utf8'));
  fs.writeFileSync(pendingFile,JSON.stringify({...pending,leases:[]}),{encoding:'utf8'});
  assert.deepEqual(await observer.observePendingCleanups([f.input('D:/project/output/file')]),[true],
    'a newer ownership declaration cannot be hidden by an older main slot');
  fs.writeFileSync(pendingFile+'.ownership','{',{encoding:'utf8'});
  await assert.rejects(observer.observePendingCleanups([f.input('D:/project/output')]),error=>error.code==='RESOURCE_LEASE_OWNER_UNKNOWN');
  fs.writeFileSync(pendingFile+'.ownership',JSON.stringify(pending),{encoding:'utf8'});
  fs.writeFileSync(pendingFile,JSON.stringify(pending),{encoding:'utf8'});
  await owner.resolvePendingCleanup('operation:0');
  assert.deepEqual(await observer.observePendingCleanups([f.input('D:/project/output')]),[false]);
  fs.writeFileSync(path.join(observer.directory,'a'.repeat(64)+'.json'),'{',{encoding:'utf8'});
  await assert.rejects(observer.observePendingCleanups([f.input('D:/project/output')]),error=>error.code==='RESOURCE_LEASE_OWNER_UNKNOWN');
});

test('confirmed path deletion ignores transfer reservations but keeps cleanup execution fencing',async()=>{
  const f=fixture(), owner=f.manager('transfer-owner'), deletion=f.manager('confirmed-delete');
  const key='transfer:op:12345678-1234-4123-8123-123456789abc';
  await owner.reservePendingTransfer(key,f.input('D:/project/output'));
  await deletion.reservePendingCleanup('delete:batch',{...f.input('D:/project/output'),confirmedPaths:true});
  await assert.rejects(deletion.reservePendingCleanup('second:batch',{...f.input('D:/project/output'),confirmedPaths:true}),HostOperationLeaseConflictError);
  await deletion.resolvePendingCleanup('delete:batch');
  await owner.resolvePendingTransfer(key,'op');
});
