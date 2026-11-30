const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../extension.js'),'utf8');
const start=source.indexOf('async function agentLifecycle(options = {})'),end=source.indexOf('\nfunction acceptCleanupCall(',start);
assert.ok(start>=0&&end>start);
function fixture(){
 let answer,change=()=>{};const events=[],payload={action:'stop',projectDir:'/srv/project',installDir:'/srv/agent',stateDir:'/srv/state',expectedWindow:{server:'31',session:'x-worker-w-agent',windowName:'agent',windowId:'@12'}};
 const scope={require:()=>({agentPayload:()=>payload,agentRemoteCommand:()=>'',runAgentRemote:async(_args,request)=>{if(request.action==='inspectWindow'){events.push('inspect');return {ok:true,bound:false,window:payload.expectedWindow}}events.push('remote');return {ok:true}}}),
  apiTransferSftp:()=>({host:'host',port:22,username:'user'}),getSshArgs:()=>[],confirmationRequired:()=>Error('confirmation'),
  vscode:{window:{showWarningMessage:async(_title,opts)=>{events.push(opts.detail);change();return answer}}}};
 const run=vm.runInNewContext(source.slice(start,end)+';agentLifecycle',scope);
 const options={confirm:true,pathConfirmed:true,assertCurrent:()=>events.push('guard'),beforeAgentMutation:async()=>events.push('mutation')};
 return {run,options,events,setAnswer:v=>answer=v,setChange:v=>change=v};
}
test('explicit old Agent window selection cancels without mutation and confirms exact target',async()=>{
 const f=fixture();await assert.rejects(f.run(f.options),/CANCELLED/);assert.ok(!f.events.includes('mutation')&&!f.events.includes('remote'));
 const detail = f.events.find(value => typeof value === 'string' && value.includes('/srv/project'));
 assert.match(detail,/\/srv\/project/);assert.match(detail,/@12/);
 f.setAnswer('仅关闭此窗口');await f.run(f.options);assert.deepEqual(f.events.slice(-3),['mutation','guard','remote']);
});
test('Agent window selection rechecks context after human confirmation',async()=>{
 const f=fixture();let current=true;f.options.assertCurrent=()=>{if(!current)throw Error('changed')};f.setAnswer('仅关闭此窗口');f.setChange(()=>current=false);
 await assert.rejects(f.run(f.options),/changed/);assert.ok(!f.events.includes('mutation')&&!f.events.includes('remote'));
});
test('explicit SSH default user never inherits another project server user',()=>{
 const from=source.indexOf('function apiTransferSftp(params = {})'),to=source.indexOf('\nfunction publicServerRecord(',from);
 const context={getActiveSharedServer:()=>({user:'other-user',host:'other'}),sharedServerForOptions:()=>({user:'other-user'}),
  firstNonEmpty:(...v)=>v.find(x=>typeof x==='string'&&x.trim())||'',normalizeSshPort:(v,f)=>Number(v)||f,
  requestedRemotePath:()=>'',resolvedConnectTimeoutSeconds:()=>5};
 const resolve=vm.runInNewContext(source.slice(from,to)+';apiTransferSftp',context);
 const result=resolve({server:{host:'configured',user:'',port:22}});
 assert.equal(result.host,'configured');assert.equal(result.username,'');assert.equal(result.port,22);
});
