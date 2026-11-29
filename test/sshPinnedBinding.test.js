const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');

test('bound SSH preserves the requested argv and verifies its authentication', async () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('function parsedSshConfiguration(');
  const last = source.indexOf('\n}', source.indexOf('async function assertBoundSshIdentity(', first)) + 2;
  assert.ok(first >= 0 && last > first);
  const calls = [];
  let altered = false;
  const sandbox = { crypto, process: { env: {} }, sshConfigInspectionTransport: async args => {
    calls.push(Array.from(args));
    return `hostname host.example\nuser alice\nport 2222\nidentityfile ${altered ? '/changed' : '/key'}\n`;
  } };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(first, last) + '\nthis.check=assertBoundSshIdentity;', sandbox);
  const binding = { alias: 'alias', requestedUser: '', requestedPort: 22, hostname: 'host.example', user: 'alice', port: 2222,
    authentication: [['identityfile', crypto.createHash('sha256').update('/key').digest('hex')]] };
  await sandbox.check(binding);
  assert.deepEqual(calls, [['-G', '--', 'alias']]);
  altered = true;
  await assert.rejects(sandbox.check(binding), /SSH_BINDING_CHANGED/);
});

test('project-bound upload retains the observed task socket', () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('function resolveProjectBoundUpload('), last = source.indexOf('\n}', first) + 2;
  assert.ok(first >= 0 && last > first);
  const path = require('node:path');
  const sandbox = { path, process, firstNonEmpty: (...values) => values.find(Boolean) || '',
    requestedRemotePath: options => options.server.remotePath, boundSshIdentity: binding => binding,
    resolvedConnectTimeoutSeconds: () => 5, mergeIgnorePatterns: () => [], DEFAULT_IGNORES: [], FIXED_IGNORES: [],
    registeredTaskRoots: () => [] };
  const resolve = vm.runInNewContext(source.slice(first, last) + '\nresolveProjectBoundUpload', sandbox);
  const localRoot = path.resolve('branch'), server = { host: 'worker', user: 'alice', port: 22, remotePath: '/branch',
    sshBinding: {}, taskObservationSocket: '/tmp/tmux-1/custom' };
  const target = resolve(localRoot, { server, projectBinding: { localRoot, remoteRoot: '/branch' } });
  assert.equal(target.taskObservationSocket, server.taskObservationSocket);
});

test('confirmed bound single-file stream uses the declared byte count', () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('function normalizeMappedDownloadEntries('), last = source.indexOf('\n}', first) + 2;
  assert.ok(first >= 0 && last > first);
  const sandbox = { MAPPED_DOWNLOAD_MAX_ENTRIES: 256, mappedDownloadMaxFileBytes: () => 128,
    mappedDownloadMaxBatchBytes: () => 128, normalizeMappedRelativePath: value => value,
    rejectMappedDownloadKind: () => {}, requestedTransferCompression: () => 'auto', transferCompression: () => 'none' };
  const normalize = vm.runInNewContext(source.slice(first, last) + '\nnormalizeMappedDownloadEntries', sandbox);
  const entry = { remotePath: 'out/file', localRelativePath: 'out/file', bytes: 3, sha256: 'a'.repeat(64) };
  const request = { projectBinding: { localRoot: 'branch', remoteRoot: '/branch' },
    server: { projectBoundTarget: true, sshBinding: {} }, kind: 'files', confirm: true, pathConfirmed: true, entries: [entry] };
  const plan = normalize(request);
  assert.equal(plan.maxFileBytes, 3); assert.equal(plan.maxBatchBytes, 3); assert.equal(plan.entries[0].bytes, 3);
  assert.equal(normalize({ ...request, confirm: false }).maxBatchBytes, 128);
  assert.equal(normalize({ ...request, memoryOnly: true }).maxBatchBytes, 128);
});

test('mapped stream rejects a changed declared size before writing', async () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('async function extractMappedTarStream('), last = source.indexOf('\n}', first) + 2;
  assert.ok(first >= 0 && last > first);
  const sandbox = { path: require('node:path'), MAPPED_DOWNLOAD_DEFAULT_MAX_BATCH_BYTES: 128, MAPPED_TAR_BLOCK: 512,
    createTarByteReader: () => ({ take: async () => Buffer.from([1]) }), parseMappedTarHeader: () => ({ name: 'out/file', typeflag: '0', size: 4 }),
    cleanupMappedStagingFiles: (_root, residuals) => { assert.equal(residuals.length, 0); return []; },
    fs: { mkdirSync: () => assert.fail('size mismatch must precede local writes') } };
  const extract = vm.runInNewContext(source.slice(first, last) + '\nextractMappedTarStream', sandbox);
  await assert.rejects(extract({ stream: {}, byArchiveName: new Map([['out/file', { bytes: 3 }]]),
    localPath: '.', maxFileBytes: 10, maxBatchBytes: 10 }), /tar 条目未通过映射校验/);
});

test('branch inventory uses the frozen SSH alias and authentication', async () => {
  const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
  const first = source.indexOf('async function cleanupFileTransport('), last = source.indexOf('\n}', first) + 2;
  assert.ok(first >= 0 && last > first);
  const path = require('node:path'), binding = { alias: 'branch-alias', user: 'alice', port: 2222 };
  let observed, installs = 0, readOptions;
  const sandbox = { fs: { readFileSync: () => 'fixture' }, path, Buffer, __dirname: '.',
    directSyncTarget: value => { observed = value; return value; },
    assertBoundSshIdentity: async () => {},
    runtimePrepareRequest: () => ({ sha256: 'hash', programRelativePath: 'program', request: {} }),
    remoteRuntimeIdentities: new Map(), remoteRuntimePrograms: new Set(),
    remoteRuntimeCommand: () => 'fixture', shellQuote: value => value,
    ensureRemoteRuntimeProgram: async () => { installs++; }, runRemoteBatchSsh: async (...args) => { readOptions = args[4]; return '{}'; },
    cleanupFail: code => { throw Error(code); } };
  const read = vm.runInNewContext(source.slice(first, last) + '\ncleanupFileTransport', sandbox);
  await read({ node: { kind: 'remote', root: '/branch', host: 'branch-alias', user: 'alice', port: 2222, sshBinding: binding }, action: 'inventory' });
  assert.equal(observed.sshBinding, binding);
  assert.equal(observed.projectBoundTarget, true);
  assert.equal(installs, 0);
  assert.equal(readOptions.remoteMutation, false);
});
