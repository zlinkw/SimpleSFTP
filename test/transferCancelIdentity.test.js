const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(onPersist) {
  const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
  const start = source.indexOf('"transfers.cancel": async (params = {}) => {');
  const end = source.indexOf('\n    "upload.workspace":', start);
  assert.ok(start >= 0 && end > start);
  const expression = source.slice(start, end).replace(/^"transfers\.cancel":\s*/, '').replace(/,\s*$/, '');
  const cancelled = [], writes = [];
  const operations = new Map(['a', 'b'].map(id => [id, { operationId: id, operationInstanceId: 'instance', status: 'running' }]));
  const transfers = new Map(['a', 'b'].map(id => [id + '-transfer', { id: id + '-transfer', operationId: id, cancel: () => cancelled.push(id) }]));
  const context = { activeTransfers: transfers, transferOperationLedger: operations, cancelledTransferOperations: new Map(),
    MAX_TRANSFER_OPERATIONS: 512, transferLedgerWrite: Promise.resolve(), currentTransferApiInstanceId: () => 'instance',
    persistTransferOperationLedger: async () => { writes.push('ledger'); if (onPersist) await onPersist(transfers); },
    maybeSettleTransferOperation: async () => {}, Date, String, Boolean, Error, path, process };
  return { call: vm.runInNewContext(`(${expression})`, context), operations, transfers, cancelled, writes, context };
}

test('mismatched operation and transfer do not modify either operation', async () => {
  const f = fixture();
  const result = await f.call({ operationId: 'a', transferId: 'b-transfer' });
  assert.equal(result.cancelled, false);
  assert.equal(f.operations.get('a').status, 'running');
  assert.equal(f.context.cancelledTransferOperations.size, 0);
  assert.deepEqual(f.cancelled, []);
  assert.deepEqual(f.writes, []);
});

test('matching IDs and the original single-ID forms cancel the intended controller', async () => {
  for (const args of [{ operationId: 'a', transferId: 'a-transfer' }, { operationId: 'a' }, { transferId: 'a-transfer' }]) {
    const f = fixture();
    await f.call(args);
    assert.deepEqual(f.cancelled, ['a']);
  }
});

test('wrong instance and settled or unknown operations do not falsely cancel another transfer', async () => {
  for (const [state, instance] of [['running', 'wrong'], ['settled', 'instance'], ['outcomeUnknown', 'instance']]) {
    const f = fixture();
    Object.assign(f.operations.get('a'), { status: state, outcomeUnknown: state === 'outcomeUnknown', persisted: true });
    const result = await f.call({ operationId: 'a', transferId: 'b-transfer', operationInstanceId: instance });
    assert.equal(result.cancelled, false);
    assert.deepEqual(f.cancelled, []);
    assert.deepEqual(f.writes, []);
    assert.equal(f.operations.get('a').status, state);
  }
  const f = fixture();
  const result = await f.call({ transferId: 'a-transfer', operationInstanceId: 'wrong' });
  assert.equal(result.cancelled, false);
  assert.deepEqual(f.cancelled, []);
  assert.deepEqual(f.writes, []);
});

test('unknown or missing matching controllers do not claim successful cancellation', async () => {
  const unknown = fixture();
  Object.assign(unknown.operations.get('a'), { status: 'outcomeUnknown', outcomeUnknown: true });
  const result = await unknown.call({ operationId: 'a', transferId: 'a-transfer', operationInstanceId: 'instance' });
  assert.equal(result.cancelled, false);
  assert.equal(result.status, 'outcomeUnknown');
  assert.deepEqual(unknown.cancelled, []);
  assert.deepEqual(unknown.writes, []);
  const missing = fixture();
  missing.transfers.delete('a-transfer');
  const unresolved = await missing.call({ operationId: 'a', transferId: 'a-transfer' });
  assert.equal(unresolved.cancelled, false);
  assert.equal(unresolved.status, 'outcomeUnknown');
  assert.deepEqual(missing.writes, []);
});

test('a replaced controller is never cancelled after the ledger write awaits', async () => {
  const f = fixture(transfers => transfers.set('a-transfer', { id: 'a-transfer', operationId: 'b', cancel: () => assert.fail('wrong controller') }));
  await f.call({ operationId: 'a', transferId: 'a-transfer' });
  assert.deepEqual(f.cancelled, []);
});

test('a controller reassigned during the ledger write is not cancelled', async () => {
  const f = fixture(transfers => { transfers.get('a-transfer').operationId = 'b'; });
  const result = await f.call({ operationId: 'a', transferId: 'a-transfer' });
  assert.equal(result.cancelled, false);
  assert.deepEqual(f.cancelled, []);
});

test('settled receipt is not attributed to a controller changed during the wait', async () => {
  const f = fixture();
  Object.assign(f.operations.get('a'), { status: 'settled', persisted: true });
  let release;
  f.context.transferLedgerWrite = new Promise(resolve => { release = resolve; });
  const pending = f.call({ operationId: 'a', transferId: 'a-transfer' });
  f.transfers.get('a-transfer').operationId = 'b';
  release();
  const result = await pending;
  assert.equal(result.cancelled, false);
  assert.equal(result.settled, false);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.cancelled, []);
});

test('settled receipt is not attributed to a replaced operation during the wait', async () => {
  const f = fixture();
  Object.assign(f.operations.get('a'), { status: 'settled', persisted: true });
  let release;
  f.context.transferLedgerWrite = new Promise(resolve => { release = resolve; });
  const pending = f.call({ operationId: 'a', operationInstanceId: 'instance' });
  f.operations.set('a', { operationId: 'a', operationInstanceId: 'other', status: 'settled', persisted: true });
  release();
  const result = await pending;
  assert.equal(result.cancelled, false);
  assert.equal(result.settled, false);
  assert.deepEqual(f.writes, []);
});


test('consumer root binds all cancellation address forms without requiring a new ID', async () => {
  for (const args of [{ operationId: 'a' }, { transferId: 'a-transfer' }, { id: 'a-transfer' }, { operationId: 'a', transferId: 'a-transfer' }]) {
    for (const [root, expected] of [['C:/project-a', 'cancelling'], ['C:/other', 'identityMismatch'], ['', 'outcomeUnknown']]) {
      const f = fixture();
      f.operations.get('a').origin = { localPath: 'C:/project-a' };
      const result = await f.call({ ...args, consumerRoot: root });
      assert.equal(result.status, expected);
      assert.deepEqual(f.cancelled, expected === 'cancelling' ? ['a'] : []);
      if (expected !== 'cancelling') {
        assert.deepEqual(f.writes, []);
        assert.equal(f.context.cancelledTransferOperations.size, 0);
        assert.equal(f.operations.get('a').status, 'running');
      }
    }
    const f = fixture();
    const result = await f.call({ ...args, consumerRoot: 'C:/project-a' });
    assert.equal(result.status, 'outcomeUnknown');
    assert.deepEqual(f.cancelled, []);
    assert.deepEqual(f.writes, []);
    assert.equal(f.context.cancelledTransferOperations.size, 0);
  }
});

test('consumer root and every operation controller are rechecked after the ledger wait', async () => {
  for (const mutation of ['root', 'record', 'controller', 'reassigned']) {
    let f;
    f = fixture(transfers => {
      if (mutation === 'root') f.operations.get('a').origin.localPath = 'C:/other';
      if (mutation === 'record') f.operations.set('a', { operationId: 'a', origin: { localPath: 'C:/project-a' } });
      if (mutation === 'controller') transfers.set('a-transfer', { operationId: 'a', cancel: () => assert.fail('replacement cancelled') });
      if (mutation === 'reassigned') transfers.get('a-transfer').operationId = 'b';
    });
    f.operations.get('a').origin = { localPath: 'C:/project-a' };
    const result = await f.call({ operationId: 'a', consumerRoot: 'C:/project-a' });
    assert.equal(result.status, mutation === 'root' ? 'identityMismatch' : 'outcomeUnknown');
    assert.equal(result.cancelled, false);
    assert.deepEqual(f.cancelled, []);
    assert.deepEqual(f.writes, ['ledger']);
  }
});

test('settled ownership drift during the receipt wait is not reported as settled', async () => {
  const f = fixture();
  Object.assign(f.operations.get('a'), { status: 'settled', persisted: true, origin: { localPath: 'C:/project-a' } });
  let release;
  f.context.transferLedgerWrite = new Promise(resolve => { release = resolve; });
  const pending = f.call({ operationId: 'a', consumerRoot: 'C:/project-a' });
  f.operations.get('a').origin.localPath = 'C:/other';
  release();
  const result = await pending;
  assert.equal(result.status, 'identityMismatch');
  assert.equal(result.settled, false);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.cancelled, []);
});


test('operation cancellation binds all original controllers and excludes replacements', async () => {
  for (const mode of ['normal', 'finished', 'replacement']) {
    const f = fixture(transfers => {
      if (mode === 'finished') transfers.delete('a-extra');
      if (mode === 'replacement') transfers.set('a-extra', { id: 'a-extra', operationId: 'b', cancel: () => assert.fail('replacement cancelled') });
    });
    f.operations.get('a').origin = { localPath: 'C:/project-a' };
    f.transfers.set('a-extra', { id: 'a-extra', operationId: 'a', cancel: () => f.cancelled.push('extra') });
    const result = await f.call({ operationId: 'a', consumerRoot: 'C:/project-a' });
    assert.equal(result.status, mode === 'replacement' ? 'outcomeUnknown' : 'cancelling');
    assert.deepEqual(f.cancelled, mode === 'normal' ? ['a', 'extra'] : mode === 'finished' ? ['a'] : []);
    assert.deepEqual(f.writes, ['ledger']);
  }
});


test('a transfer without a ledger record uses its explicit controller origin when available', async () => {
  const f = fixture();
  f.operations.delete('a');
  f.transfers.get('a-transfer').resourceOrigin = { localPath: 'C:/project-a' };
  const result = await f.call({ transferId: 'a-transfer', consumerRoot: 'C:/project-a' });
  assert.equal(result.cancelled, true);
  assert.deepEqual(f.cancelled, ['a']);
  assert.deepEqual(f.writes, []);
});
