const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {AsyncLocalStorage}=require('node:async_hooks');

test('interactive file upload records and settles the frozen project and target scope',async()=>{
  const source=fs.readFileSync(path.join(__dirname,'../extension.js'),'utf8');
  const start=source.indexOf('async function uploadFiles(options = {})'),end=source.indexOf('\nfunction setUploadOperationStage(',start);
  assert.ok(start>=0&&end>start);
  const events=[],context=new AsyncLocalStorage(),target={host:'worker',port:22,remotePath:'/project',username:''},scope={paths:['out']};
  let fails=false;
  const box={transferContext:context,activeUploadOperations:new Map(),resolveLocalWorkspacePath:()=>'/local/project',
    resolveUploadSftp:()=>target,uploadFilesTransferScope:()=>scope,nextTransferId:prefix=>prefix,
    transferRequestKey:()=> 'request',beginTransferOperation:async(...args)=>events.push(['begin',...args]),
    finishTransferOperation:async id=>events.push(['finish',id]),
    createTransferController:()=>({dispose:()=>events.push(['dispose'])}),withHostOperationLease:async(_a,_b,_c,fn)=>fn(),
    setUploadOperationStage:()=>{},uploadFilesCore:async options=>{events.push(['core',options.expectedTransferTarget,context.getStore().uploadFilesScope]);if(fails)throw Error('cancelled');return {ok:true}},
    formatError:error=>error.message,vscode:{window:{showErrorMessage:message=>events.push(['error',message])}}};
  vm.runInNewContext(source.slice(start,end)+'\nthis.uploadFiles=uploadFiles;',box);
  assert.equal((await box.uploadFiles({files:['out']})).ok,true);
  assert.equal(events[0][0],'begin');assert.equal(events[0][6],scope);
  assert.equal(events[0][7].localPath,'/local/project');assert.equal(events[0][7].username,'');
  assert.equal(events[1][1],target);assert.equal(events[1][2],scope);assert.equal(events[3][0],'finish');
  fails=true;events.length=0;assert.equal((await box.uploadFiles({files:['out']})).ok,false);
  assert.deepEqual(events.map(row=>row[0]),['begin','core','dispose','finish','error']);
});
