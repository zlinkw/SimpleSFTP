const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const linux=p=>'/mnt/'+p[0].toLowerCase()+p.slice(2).replace(/\\/g,'/');
test('cleanup progress counts actual remaining frozen entries and bytes without reading weights',()=>{
  const fixture=path.resolve(__dirname,'cleanupDeleteProgress.fixture.py'),engine=path.resolve(__dirname,'../cleanup-files.py');
  const args=process.platform==='win32'?['--distribution',process.env.SIMPLE_TEST_WSL_DISTRO||'Ubuntu-Codex','--exec','python3',linux(fixture),linux(engine)]:[fixture,engine];
  const proc=spawnSync(process.platform==='win32'?'wsl.exe':'python3',args,{encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(proc.status,0,proc.stderr||proc.stdout);assert.deepEqual(JSON.parse(proc.stdout),{ok:true,actualRemainingFiles:true});
});


test('confirmed managed deletion is retired fail-closed with no mutation, tmux window, or receipt payload',()=>{
  const fixture=path.resolve(__dirname,'cleanupManaged.fixture.py'),engine=path.resolve(__dirname,'../cleanup-files.py');
  const args=process.platform==='win32'?['--distribution',process.env.SIMPLE_TEST_WSL_DISTRO||'Ubuntu-Codex','--exec','python3',linux(fixture),linux(engine)]:[fixture,engine];
  const proc=spawnSync(process.platform==='win32'?'wsl.exe':'python3',args,{encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(proc.status,0,proc.stderr||proc.stdout);assert.deepEqual(JSON.parse(proc.stdout),{ok:true,managedDeleteRetired:true,receiptsRequired:false});
});
