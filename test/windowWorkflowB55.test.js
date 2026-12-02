const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname,"../extension.js"),"utf8");

test("current window transfer view uses the API projection and refreshes only on request", async () => {
  const a=source.indexOf("async function transferListSnapshot("), b=source.indexOf("/** 守卫与只读 transfers.list",a);assert.ok(a>=0&&b>a);
  let read=0, shown=[];
  const box={ activeUploadOperations:new Map(), listTransferOperationState:async()=>({instanceId:"window-a",operations:[{id:"old",operationInstanceId:"window-b",status:"running"}],settledOperations:[],pendingScopes:[]}),
    listActiveTransfers:()=>{read++;return read===1?[{id:"t",operation:"upload.files",localPath:"C:/p",remotePath:"/work",host:"server",phase:"transferring",transferredBytes:5,totalBytes:10}]:[]},
    currentTransferBusySnapshot:()=>({}),vscode:{window:{showQuickPick:async(items,opts)=>{shown.push({items,opts});return shown.length===1?items[0]:undefined;}}} };
  vm.createContext(box);vm.runInContext(source.slice(a,b),box);
  await box.showTransfers();assert.equal(read,2);assert.match(shown[0].items[1].label,/本地 → 远端/);assert.match(shown[0].items[1].description,/transferring.*5\/10/);
  assert.match(shown[0].items[1].detail,/server:\/work/);assert.equal(shown[0].items.some(item=>item.detail==="old"),false);assert.match(shown[1].opts.placeHolder,/没有传输/);
});


test("transfer view is reachable from the action tree and command registration", () => {
  const pkg=require("../package.json");assert.ok(pkg.contributes.commands.some(item=>item.command==="simpleSftp.showTransfers"));
  assert.match(source,/registerCommand\("simpleSftp\.showTransfers"/);
  const a=source.indexOf("class ActionTreeProvider"),b=source.indexOf("class ActionTreeItem",a);assert.ok(a>=0&&b>a);
  const Provider=vm.runInNewContext(source.slice(a,b)+";ActionTreeProvider",{ActionTreeItem:class {constructor(item){Object.assign(this,item);}}});
  assert.ok(new Provider().getChildren().some(item=>item.command==="simpleSftp.showTransfers"));
});


test("current instance and phase progress are accurately displayed", async () => {
  const a=source.indexOf("async function transferListSnapshot("), b=source.indexOf("/** 守卫与只读 transfers.list",a);
  const local={id:"local",stage:"preparing-files"}; let shown;
  const box={activeUploadOperations:new Map([["local",local]]), listTransferOperationState:async()=>({instanceId:"one",operations:[local,{id:"other",operationInstanceId:"two",stage:"old"},{id:"unknown",stage:"old"},{id:"current",operationInstanceId:"one",status:"running",stage:"waiting"}],settledOperations:[],pendingScopes:[]}),
    listActiveTransfers:()=>[{id:"hash",operation:"upload.files",phase:"hashing",transferredBytes:0,processedBytes:100,processedFiles:2},{id:"verify",operation:"download",phase:"verifying",transferredBytes:0,processedBytes:90}],currentTransferBusySnapshot:()=>({}),vscode:{window:{showQuickPick:async items=>{shown=items;}}}};
  vm.createContext(box);vm.runInContext(source.slice(a,b),box);await box.showTransfers();
  assert.match(shown[1].description,/hashing.*阶段已处理 100 字节.*2 个文件/);assert.match(shown[2].description,/verifying.*阶段已处理 90 字节/);
  assert.match(shown[3].label,/本地 → 远端/);assert.equal(shown[4].label,"传输请求");assert.equal(shown.length,5);
});
