"""C1/C2/C4 paired contract fixture: controlled fast isolation, exact subtree
single-writer locks and registered isolated-subtree permanent deletion.
Isolation/restore use retained scratch files; deletion uses FakeOS only."""
import builtins, json, os, pathlib, subprocess, sys, tempfile

# exec into a shared namespace: runpy.run_path returns a *copy*, so function
# patches must target the real globals the engine functions close over.
engine_src = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
module = {"__name__": "cleanup_files_fixture", "__file__": str(pathlib.Path(sys.argv[1]).resolve())}
exec(compile(engine_src, sys.argv[1], "exec"), module)
# Simulate lost registrations without deleting their real files.
hidden_controls = set()
real_read_control = module["read_control_json"]
real_write_control = module["write_control_json"]
def read_control(root, rel, *args):
    return None if rel in hidden_controls else real_read_control(root, rel, *args)
def write_control(root, rel, value):
    hidden_controls.discard(rel)
    return real_write_control(root, rel, value)
module["read_control_json"] = read_control
module["write_control_json"] = write_control

# isolate renames run through parent_cd, which changes the process cwd;
# any later subprocess must reference the engine by its absolute path.
engine_path = str(pathlib.Path(sys.argv[1]).resolve())
root = pathlib.Path(tempfile.mkdtemp(prefix='plan-isolate-'))
outputs = root / 'work_dirs'
weight_dir = outputs / 'run1'
weight_dir.mkdir(parents=True)
weight = weight_dir / 'weight.bin'
with weight.open('wb') as stream:
    stream.truncate(64 * 1024 * 1024)  # sparse fixture; contents must never be read
(weight_dir / 'artifact_manifest.json').write_text(json.dumps({"schemaVersion": 1, "case": "c", "seed": 1}), encoding='utf-8')
_, identity = module['root_guard'](str(root))
BATCH = 'job-' + 'a' * 48

data_reads = []
original_open = builtins.open
def guarded_open(file, mode='r', *args, **kwargs):
    text = str(file)
    if 'b' in mode and 'w' not in mode and '+' not in mode and 'x' not in mode \
            and text.startswith(str(outputs) + os.sep) and 'manifest' not in os.path.basename(text):
        data_reads.append(text)
    return original_open(file, mode, *args, **kwargs)
builtins.open = guarded_open

def isolate_target(name, batch=BATCH, **target_extra):
    return {'relativePath': 'work_dirs/' + name, 'destination': 'clean_dir/' + batch + '/work_dirs/' + name,
            'type': 'directory', 'archiveBatch': batch, **target_extra}

def isolate_request(name, **extra):
    target = isolate_target(name, **extra)
    value = module['isolate_inspect'](str(root), target)
    return {**target, **value, 'destination': target['destination']}

def run(request):
    request.setdefault('root', str(root)); request.setdefault('rootIdentity', identity)
    return module['main'](request)

def expect_code(request, code):
    try:
        run(request)
    except module['GuardError'] as error:
        assert error.code == code, (code, error.code, error.reason)
        return error
    raise AssertionError('expected ' + code)

def isolation_state(rel):
    return module['isolation_state'](str(root), rel)

# 1) fast inspect proves top-level identity with zero data-content reads.
frozen = isolate_request('run1')
assert frozen['fingerprintMode'] == 'top_level' and 'contentFingerprint' not in frozen, frozen
assert not data_reads, data_reads
assert any(row.get('path') == 'artifact_manifest.json' for row in frozen['inventory'])
# the engine itself answers the per-backend background-delete capability on
# every isolate inspect; the plugin only advertises safety when it sees this.
probe = run({'action': 'inspect', 'isolate': True, 'operationId': 'op-iso-probe', 'target': frozen})
assert probe['ok'] is True and probe.get('backgroundIsolatedDelete') == 1, probe
assert probe['target']['fingerprint'] == frozen['fingerprint'], probe

# 2) isolate renames into the intent batch with no content reads; the pending
# isolation mapping registers and MANIFEST facts stay inventory-free.
done = run({'action': 'isolate', 'operationId': 'op-iso-run1', 'target': frozen})
assert done['ok'] and done['receipt']['phase'] == 'completed'
# 0.2.111 completion receipt: move-moment facts only, bound to this operation.
receipt = done['receipt']
assert receipt['isolationCompletionProtocol'] == 1 and receipt['renameCommitted'] is True \
    and receipt['sourceMissingAtMove'] is True and receipt['registered'] is True \
    and receipt['executorsChecked'] is True and receipt['executors'] == [], receipt
assert receipt['archiveBatch'] == BATCH and receipt['sourceRelativePath'] == 'work_dirs/run1' \
    and receipt['destinationRelativePath'] == 'clean_dir/' + BATCH + '/work_dirs/run1', receipt
moved = root / 'clean_dir' / BATCH / 'work_dirs' / 'run1'
assert moved.is_dir() and (moved / 'weight.bin').exists() and not weight_dir.exists()
assert not data_reads, data_reads
state = isolation_state('clean_dir/' + BATCH + '/work_dirs/run1')
assert state and state['state'] == 'isolated' and state['destination'].endswith('work_dirs/run1'), state
# the registration persists the same move-moment facts next to the stable identity
assert state.get('isolationCompletionProtocol') == 1 and state.get('renameCommitted') is True \
    and state.get('sourceMissingAtMove') is True and state.get('registered') is True \
    and state.get('executorsChecked') is True and state.get('executors') == [], state
assert state.get('archiveBatch') == BATCH and state.get('sourceRelativePath') == 'work_dirs/run1' \
    and state.get('destinationRelativePath') == 'clean_dir/' + BATCH + '/work_dirs/run1', state
assert state.get('device') is not None and state.get('inode') is not None, state
manifest_lines = (root / 'clean_dir' / 'MANIFEST.md').read_text(encoding='utf-8').splitlines()
assert any('"phase":"intent"' in line for line in manifest_lines) and any('"phase":"completed"' in line for line in manifest_lines)
assert not any('"inventory"' in line for line in manifest_lines), 'isolate audit must stay a compact fact'

# 3) a new run recreates the canonical path; the frozen binding keeps the
# isolation completed — check/settle acknowledge it, and the new data is never
# re-moved, re-deleted or mistaken for the old source.
weight_dir.mkdir(parents=True)
(weight_dir / 'new-run.txt').write_text('new run data', encoding='utf-8')
frozen_keys = ('relativePath', 'destination', 'type', 'fingerprint', 'inode', 'device', 'fingerprintMode')
settle_target = {key: frozen[key] for key in frozen_keys}
settled3 = run({'action': 'settle', 'settledAction': 'isolate', 'operationId': 'op-iso-run1', 'target': settle_target})
assert settled3['ok'] and settled3['receipt']['fingerprintMode'] == 'top_level', settled3
checked3 = run({'action': 'check', 'operationId': 'op-iso-run1', 'target': settle_target})
assert checked3['state'] == 'completed' and checked3.get('verifiedBy') == 'destination_identity', checked3
assert (weight_dir / 'new-run.txt').read_text(encoding='utf-8') == 'new run data'
assert (moved / 'weight.bin').exists() and not data_reads

# 3b) crash window plus recreation: rename committed, the registration never
# landed, then the new run recreates the source path. The frozen destination
# identity still proves completion; settle repairs the record and never
# touches the recreated directory.
(outputs / 'run8').mkdir()
(outputs / 'run8' / 'old.bin').write_text('old', encoding='utf-8')
frozen8 = isolate_request('run8')
run({'action': 'isolate', 'operationId': 'op-iso-run8', 'target': frozen8})
crashed8 = 'clean_dir/' + BATCH + '/work_dirs/run8'
hidden_controls.add(module['isolation_control_rel'](crashed8))
recreated8 = outputs / 'run8'
recreated8.mkdir()
(recreated8 / 'fresh.txt').write_text('fresh', encoding='utf-8')
crashed8 = 'clean_dir/' + BATCH + '/work_dirs/run8'
assert isolation_state(crashed8) is None
settled8 = run({'action': 'settle', 'settledAction': 'isolate', 'operationId': 'op-iso-run8',
                'target': {key: frozen8[key] for key in frozen_keys}})
assert settled8['ok'] and settled8['receipt']['fingerprintMode'] == 'top_level', settled8
assert isolation_state(crashed8)['state'] == 'isolated'
# Honesty: a settle-repaired registration records the repaired fact ONLY. It
# never fabricates the move-moment completion fields it did not witness.
repaired8 = isolation_state(crashed8)
assert 'isolationCompletionProtocol' not in repaired8 and 'renameCommitted' not in repaired8 \
    and 'sourceMissingAtMove' not in repaired8 and 'registered' not in repaired8, repaired8
assert (recreated8 / 'fresh.txt').read_text(encoding='utf-8') == 'fresh'

# 3c) insufficient evidence: nothing was ever renamed and the canonical is
# still present — settle stays unknown and moves nothing.
(outputs / 'run9').mkdir()
frozen9 = isolate_request('run9')
expect_code({'action': 'settle', 'settledAction': 'isolate', 'operationId': 'op-iso-run9',
             'target': {key: frozen9[key] for key in frozen_keys}}, 'SOURCE_RECREATED_OR_NOT_MOVED')
assert (outputs / 'run9').is_dir() and not (root / 'clean_dir' / BATCH / 'work_dirs' / 'run9').exists()

# 4) crash window: rename committed but the completion record never did.
# Recreate exactly that filesystem state by dropping the registration file.
(outputs / 'run2').mkdir()
(outputs / 'run2' / 'epoch.ckpt').write_text('ckpt', encoding='utf-8')
frozen2 = isolate_request('run2')
run({'action': 'isolate', 'operationId': 'op-iso-run2', 'target': frozen2})
crashed_rel = 'clean_dir/' + BATCH + '/work_dirs/run2'
hidden_controls.add(module['isolation_control_rel'](crashed_rel))
assert isolation_state(crashed_rel) is None and (root / crashed_rel).is_dir()
settled = run({'action': 'settle', 'settledAction': 'isolate', 'operationId': 'op-iso-run2',
               'target': {key: frozen2[key] for key in ('relativePath', 'destination', 'type', 'fingerprint', 'inode', 'device', 'fingerprintMode')}})
assert settled['ok'] and settled['receipt']['fingerprintMode'] == 'top_level'
assert isolation_state(crashed_rel)['state'] == 'isolated'

# 5) required-input overlap blocks the affected isolate before any mutation;
# an input outside the source never blocks; missing inputs never block.
(outputs / 'run3').mkdir()
(outputs / 'run3' / 'epoch.ckpt').write_text('needed by new job', encoding='utf-8')
overlap = {'action': 'isolate', 'operationId': 'op-iso-run3', 'target': isolate_target('run3', requiredInputs=['work_dirs/run3/epoch.ckpt'])}
expect_code(overlap, 'ISOLATE_REQUIRED_INPUT_OVERLAP')
assert (outputs / 'run3' / 'epoch.ckpt').exists() and not (root / 'clean_dir' / BATCH / 'work_dirs' / 'run3').exists()
missing_input = isolate_request('run3', requiredInputs=['work_dirs/gone/epoch.ckpt'])
run({'action': 'isolate', 'operationId': 'op-iso-run3', 'target': missing_input})
assert not (outputs / 'run3').exists() and (root / 'clean_dir' / BATCH / 'work_dirs' / 'run3' / 'epoch.ckpt').exists()

# 6) shape and destination guards.
(outputs / 'run4').mkdir()
expect_code({'action': 'isolate', 'operationId': 'op-x', 'target': {'relativePath': 'work_dirs/run4', 'type': 'directory',
          'destination': 'clean_dir/work_dirs/run4'}}, 'UNSAFE_ARCHIVE_BATCH')
expect_code({'action': 'isolate', 'operationId': 'op-x', 'target': {'relativePath': 'work_dirs/run4', 'type': 'directory',
          'destination': 'clean_dir/work_dirs/run4', 'archiveBatch': BATCH}}, 'UNSAFE_DESTINATION')
(outputs / 'run5').mkdir()
(root / 'clean_dir' / BATCH / 'work_dirs' / 'run5').mkdir(parents=True)
expect_code({'action': 'isolate', 'operationId': 'op-x', 'target': isolate_target('run5')}, 'DESTINATION_EXISTS')

# 7) C2 subtree locks: leaf exclusive, ancestors shared. Disjoint siblings run
# in parallel; parent/child and same-path overlap block with OPERATION_BUSY
# without ever holding the root mutation lock. The engine entry itself refuses
# an overlapping target while an external writer holds the subtree chain.
held = module['acquire_target_locks'](str(root), ['work_dirs/run6/deep'])
try:
    (outputs / 'run7').mkdir()
    sibling = isolate_request('run7')
    parallel = module['acquire_target_locks'](str(root), ['work_dirs/run7'])  # disjoint sibling chain is compatible
    for stream in parallel:
        stream.close()
    run({'action': 'isolate', 'operationId': 'op-iso-run7', 'target': sibling})
    assert not (outputs / 'run7').exists()
    (outputs / 'run6').mkdir(exist_ok=True)
    for overlap in (['work_dirs/run6'], ['work_dirs/run6/deep'], ['work_dirs/run6/deep/leaf']):
        try:
            module['acquire_target_locks'](str(root), overlap)
        except module['GuardError'] as error:
            assert error.code == 'OPERATION_BUSY', (overlap, error.code)
        else:
            raise AssertionError('expected OPERATION_BUSY for ' + overlap[-1])
    busy = subprocess.run([sys.executable, '-B', engine_path],
                          input=json.dumps({'root': str(root), 'action': 'isolate', 'operationId': 'op-x', 'target': isolate_target('run6')}),
                          capture_output=True, text=True, timeout=8)
    assert busy.returncode == 0 and json.loads(busy.stdout)['error']['code'] == 'OPERATION_BUSY', (busy.returncode, busy.stdout, busy.stderr)
    assert (outputs / 'run6').is_dir()
finally:
    for stream in held:
        stream.close()
# The mutations never parked the root mutation lock: a fresh root mutation
# lock stays immediately acquirable (C2 short control transaction).
control = module['mutation_lock'](str(root)); control.close()

# Permanent deletion exercises the same engine against FakeOS.
import fastdelete_harness as H
tree = H.Tree()
tree.seed_base()
virtual = H.build_engine(tree, engine_path)
vroot, vid = virtual["root_guard"](tree.root)
venv = virtual["main"].__globals__
records = {}
venv["read_control_json"] = lambda root, rel, *args: records.get(rel)
venv["write_control_json"] = lambda root, rel, value: records.__setitem__(rel, dict(value))
venv["current_cleanup_executors"] = lambda *args: []
rel = "clean_dir/" + BATCH + "/work_dirs/run2"
for folder in ("clean_dir", "clean_dir/" + BATCH, "clean_dir/" + BATCH + "/work_dirs", rel):
    tree.add_dir(vroot + "/" + folder)
tree.add_file(vroot + "/" + rel + "/model.bin", b"model")
record_key = virtual["isolation_control_rel"](rel)
records[record_key] = {"schemaVersion": 1, "state": "isolated", "destination": rel}
def vrun(request):
    return virtual["main"]({"root": vroot, "rootIdentity": vid, **request})
vrefuse = H.make_refusal(virtual)
entry = vrun({"action": "batch-inspect", "authorizationMode": "confirmed_paths",
              "targets": [{"relativePath": rel, "type": "directory"}]})["targets"][0]
vrefuse(lambda: vrun({"action": "delete", "target": {**entry, "destination": rel,
    "authorizationMode": "confirmed_paths"}}), "UPDATE_REQUIRED")
request = {"action": "delete-fast", "authorizationMode": "confirmed_paths",
           "operationId": "fake-delete", "entries": [entry]}
assert vrun(request)["ok"] and vroot + "/" + rel not in tree.entries
assert records[record_key]["state"] == "deleted"
assert vrun({"action": "batch-verify", "authorizationMode": "confirmed_paths", "entries": [entry]})["targets"][0]["status"] == "gone"
vrefuse(lambda: vrun(request), "MISSING_TARGET")
# Historical deletion is not present-day filesystem proof.
check = vrun({"action": "check", "target": {"relativePath": rel, "destination": rel,
    "type": "directory", "authorizationMode": "confirmed_paths"}})
assert check["state"] == "unknown" and check["code"] == "CLEANUP_REQUERY_REQUIRED"
tree.add_dir(vroot + "/" + rel)
tree.add_file(vroot + "/" + rel + "/fresh.bin", b"keep")
vrefuse(lambda: vrun(request), "ENTRY_IDENTITY_CHANGED")
assert tree.entries[vroot + "/" + rel + "/fresh.bin"][2] == b"keep"
assert all(name.startswith("./") and "/" not in name[2:] for name, parent in tree.removed + tree.rmdired)
for protected in ("clean_dir", "clean_dir/MANIFEST.md", "clean_dir/.operations/isolation"):
    vrefuse(lambda: vrun({"action": "batch-inspect", "authorizationMode": "confirmed_paths",
        "targets": [{"relativePath": protected, "type": "directory"}]}), "PROTECTED_PATH")

# 10) restore clears the isolation registration so a later confirmed delete
# requires a fresh registration. Restore keeps the ordinary move contract
# (full content verification), so fast-path reads are snapshotted before it.
fast_reads = list(data_reads)
archived2 = 'clean_dir/' + BATCH + '/work_dirs/run3'
restore_target = {'relativePath': archived2, 'type': 'directory', 'archiveBatch': BATCH, 'destination': 'work_dirs/run3'}
restore_preview = run({'action': 'inspect', 'archived': True, 'target': dict(restore_target)})
restored = run({'action': 'restore', 'operationId': 'op-restore-run3',
                'target': {**restore_target, 'fingerprint': restore_preview['target']['fingerprint']}})
assert restored['ok'] and (outputs / 'run3' / 'epoch.ckpt').exists()
assert isolation_state(archived2)['state'] == 'restored'
assert not fast_reads, ('data content was read on fast paths', fast_reads[:3])
assert any('epoch.ckpt' in read for read in data_reads), 'ordinary restore must still verify restored content fully'
print(json.dumps({'ok': True, 'fastIsolate': True, 'subtreeLocks': True, 'registeredDeletion': True}))
