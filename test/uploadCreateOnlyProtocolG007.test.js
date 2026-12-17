'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { AsyncLocalStorage } = require('node:async_hooks');

const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
const fakeShellQuote = s => 'G007Q(' + Buffer.from(String(s), 'utf8').toString('base64') + ')';
const take = name => {
  const match = source.match(new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?^}', 'm'));
  assert.ok(match, 'production helper absent: ' + name);
  return match[0];
};

for (const apiMode of [true, false]) {
  test(`upload progress carries the protected scope to its consumer (apiMode=${apiMode})`, async () => {
    const transferContext = new AsyncLocalStorage();
    const scope = { createOnly: true, source: 'synthetic-source', target: 'synthetic-target' };
    const box = {
      transferContext,
      nextTransferId: () => 'synthetic-child',
      createTransferController: () => ({ status: 'running', onProgress: () => ({ dispose() {} }), dispose() {} }),
      uploadProgressCancellable: () => true,
      vscode: { ProgressLocation: { Notification: 1 }, window: { withProgress: (_options, fn) => fn({ report() {} }, undefined) } },
    };
    vm.runInNewContext(take('runUploadWithProgress') + '\nthis.run = runUploadWithProgress;', box);
    await transferContext.run({ operationId: 'synthetic-parent', uploadFilesScope: scope }, () =>
      box.run({ apiMode, localPath: 'synthetic' }, 'synthetic upload', async () => {
        assert.strictEqual(transferContext.getStore().uploadFilesScope, scope);
      }));
  });
}
function protocol() {
  const box = { Buffer, shellQuote: fakeShellQuote, require: name => {
    assert.ok(name === 'node:zlib' || name === 'zlib', 'fixture disallows module ' + name);
    return zlib;
  } };
  vm.runInNewContext(take('createOnlyUploadError') + '\n' + take('createOnlyReceiverCommand') + '\n' + take('createOnlyUploadReceipt') +
    '\nthis.make = createOnlyReceiverCommand; this.receipt = createOnlyUploadReceipt;', box, { timeout: 1500 });
  return box;
}
function requested() {
  return {
    root: '/synthetic-g007-no-remote', mode: 'receiveCreateOnly',
    createOnly: true, createOnlyProtocol: 'staged-link-v1', logicalKey: 'fake-logical',
    operationId: 'fake-op', operationInstanceId: 'fake-instance', generation: 'fake-generation',
    createOnlyManifest: { entries: [{
      path: 'new-only.txt', size: 23,
      sha256: '5229c7bae13540d2c9f38a3fdf651394ed69ab9a59e2d103052c1e4566621099',
    }] },
  };
}
const fixtureOld = [
  'def receive(root, query, stream):',
  '    print("UNSAFE_FALLBACK_RAN")',
  'if __name__ == "__main__":',
  '    receive("", {}, None)',
].join('\n');
const fixtureNew = [
  fixtureOld,
  'def receive_create_only(root, query, stream):',
  '    assert root == "/synthetic-g007-no-remote"',
  '    assert query["createOnly"] is True',
  '    assert query["createOnlyProtocol"] == "staged-link-v1"',
  '    assert "entries" not in query',
  '    assert query["createOnlyManifest"]["entries"][0]["path"] == "new-only.txt"',
  '    assert stream.read() == b"test bytes only"',
  '    print("PROTECTED_ENTRY_RAN")',
].join('\n');

function runLocalFixture(impl) {
  const cmd = protocol().make(requested(), zlib.deflateSync(Buffer.from(impl, 'utf8')).toString('base64'));
  const parts = [...cmd.matchAll(/G007Q\(([A-Za-z0-9+/=]*)\)/g)]
    .map(m => Buffer.from(m[1], 'base64').toString('utf8'));
  assert.equal(parts.length, 3, 'dedicated loader, pinned receiver, frozen request only');
  assert.equal(zlib.inflateSync(Buffer.from(parts[1], 'base64')).toString('utf8'), impl);
  const req = JSON.parse(zlib.inflateRawSync(Buffer.from(parts[2], 'base64')));
  assert.equal(req.operationId, 'fake-op');
  assert.equal(req.operationInstanceId, 'fake-instance');
  assert.equal(req.generation, 'fake-generation');
  assert.equal(req.createOnly, true);
  assert.equal(Object.hasOwn(req, 'entries'), false);
  // Real local Python runs the actual loader; both snippets above are in-memory
  // fakes with no network, filenames, or file-system mutation.
  return spawnSync('python', ['-X', 'utf8', '-I', '-B', '-c', ...parts], {
    timeout: 6000, encoding: 'utf8', windowsHide: true, input: 'test bytes only',
  });
}

test('explicit upload mode fails before legacy receiver/default entry can run', () => {
  const r = runLocalFixture(fixtureOld);
  assert.ifError(r.error);
  assert.equal(r.signal, null);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout, /UNSAFE_FALLBACK_RAN/);
});

test('explicit upload mode delivers the frozen request only to the protected entry', () => {
  const r = runLocalFixture(fixtureNew);
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'PROTECTED_ENTRY_RAN');
});

function marker(values) { return 'SIMPLE_CREATE_ONLY_COMMITTED ' + JSON.stringify(values); }
function committed(req) {
  return { operationId: req.operationId, operationInstanceId: req.operationInstanceId,
    generation: req.generation, ...req.createOnlyManifest.entries[0] };
}
const isUnknown = e => e.code === 'CREATE_ONLY_OUTCOME_UNKNOWN' &&
  e.apiData?.settlementUnknown === true && e.apiData?.retryable === false &&
  e.apiData?.notStarted !== true;
test('only a unique exact create-only receipt plus zero exit proves publication', () => {
  const { receipt } = protocol(), req = requested(), expected = committed(req);
  const found = receipt(['safe diagnostic', marker(expected)], req, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(found)), expected);
  for (const lines of [[], [marker(expected), marker(expected)],
    ['SIMPLE_CREATE_ONLY_COMMITTED {"malformed":'], ['SIMPLE_STAGE_COMMITTED legacy']]) {
    assert.throws(() => receipt(lines, req, 0), isUnknown);
  }
  assert.throws(() => receipt([marker(expected)], req, 1), isUnknown);
});
test('receipt from a different operation, generation, identity or file does not settle', () => {
  const { receipt } = protocol(), req = requested(), expected = committed(req);
  for (const [key, value] of Object.entries({ operationId: 'other-op', operationInstanceId: 'other-instance',
    generation: 'other-generation', path: 'other.txt', size: 24, sha256: 'a'.repeat(64) })) {
    assert.throws(() => receipt([marker({ ...expected, [key]: value })], req, 0), isUnknown, key);
  }
});
test('only an exact refusal with a determinate remote exit proves the target was not published', () => {
  const { receipt } = protocol(), req = requested(), expected = committed(req);
  const refusal = (code, target = expected) =>
    'SIMPLE_CREATE_ONLY_REFUSED ' + JSON.stringify({ ...target, code });
  for (const code of ['CREATE_ONLY_TARGET_EXISTS', 'CREATE_ONLY_UNSUPPORTED']) {
    assert.throws(() => receipt([refusal(code)], req, 1), e => e.code === code &&
      e.apiData?.notPublished === true && !e.apiData?.notStarted && e.apiData?.retryable === false &&
      e.apiData?.createOnlyRefusal?.operationId === req.operationId &&
      e.apiData?.createOnlyRefusal?.code === code && !e.apiData?.settlementUnknown);
  }
  for (const [lines, exit] of [
    [[refusal('CREATE_ONLY_TARGET_EXISTS')], 0],
    [[refusal('CREATE_ONLY_TARGET_EXISTS')], 255],
    [[refusal('CREATE_ONLY_STAGING_EXISTS')], 1],
    [[refusal('CREATE_ONLY_TARGET_EXISTS', { ...expected, generation: 'old-gen' })], 1],
    [[refusal('CREATE_ONLY_TARGET_EXISTS'), marker(expected)], 1],
  ]) assert.throws(() => receipt(lines, req, exit), isUnknown);
});

test('real local authenticated metadata advertises create-only only with the new receiver', async () => {
  const http = require('node:http'), { LocalApiServer } = require('../api-server');
  let validReceiver = true, actualRpcCalls = 0, discoveryFileCalls = 0;
  const vmBox = { Buffer, path, __dirname: path.join(__dirname, '..'), require: name => {
    assert.equal(name, 'node:zlib'); return zlib;
  }, API_METHOD_CAPABILITIES: { 'upload.files': { taskTransferAdmission: 1 } },
  fs: { readFileSync: (file, encoding) => validReceiver ? fs.readFileSync(file, encoding) : fixtureOld } };
  vm.runInNewContext(take('createOnlyUploadError') + '\n' + take('verifiedCreateOnlyReceiverCode') + '\n' +
    take('publishedTransferMethodOptions') + '\nthis.make = publishedTransferMethodOptions;', vmBox, { timeout: 1500 });
  const api = new LocalApiServer({ name: 'SimpleSFTP', discoveryPath: '',
    methods: { 'upload.files': () => { actualRpcCalls++; throw Error('unexpected actual RPC'); } },
    discoveryLease: { run: () => { discoveryFileCalls++; throw Error('unexpected disk lease'); } },
    methodOptions: vmBox.make() });
  function get(name, includeFreshToken = false) {
    return new Promise((resolve, reject) => {
      const req = http.get({ hostname: '127.0.0.1', port: api.port, path: '/api/v1/' + name,
        agent: false, headers: includeFreshToken ? { Authorization: 'Bearer ' + api.token } : {} }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', part => {
          body += part;
          if (body.length > 65536) req.destroy(Error('Unexpected response size'));
        });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
          catch (error) { reject(error); }
        });
      });
      req.setTimeout(2500, () => req.destroy(Error('Private local endpoint timed out')));
      req.on('error', reject);
    });
  }
  try {
    // OS ephemeral loopback port; no discovery file, VS Code or remote process.
    await api.listenOnce(0);
    api.port = api.server.address().port;
    assert.equal(api.server.address().address, '127.0.0.1');
    assert.ok(api.port > 0);
    assert.equal((await get('capabilities')).status, 401);
    const yes = await get('capabilities', true);
    assert.equal(yes.status, 200);
    assert.equal(yes.body.pid, process.pid);
    assert.equal(yes.body.methodOptions['upload.files'].createOnly, 1);
    assert.equal(yes.body.methodOptions['upload.files'].taskTransferAdmission, 1);
    validReceiver = false;
    api.methodOptions = vmBox.make();
    const oldCaps = await get('capabilities', true);
    assert.equal(oldCaps.status, 200);
    assert.equal(oldCaps.body.methodOptions['upload.files'].taskTransferAdmission, 1);
    assert.equal(Object.hasOwn(oldCaps.body.methodOptions['upload.files'], 'createOnly'), false);
    assert.equal(actualRpcCalls, 0);
    assert.equal(discoveryFileCalls, 0);
  } finally {
    await api.dispose();
  }
});
