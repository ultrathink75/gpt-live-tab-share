import test from "node:test";
import assert from "node:assert/strict";
import {historyBackup} from "../../public/history-backup.mjs";

test("R2 照合の途中で中止すると範囲取得を中断し、次のファイルに進まない",async()=>{
  const name="20261220-121212";
  const item={name,cloud:true,prefix:"mine/",files:new Map([["diary.md",{size:1}],["manual.md",{size:1}]])};
  const dir={name,async *values(){
    for (const filename of item.files.keys()) yield {kind:"file",name:filename,getFile:async()=>new Blob(["x"])};
  }};
  const controls={stopBackup:{}};
  const started=Promise.withResolvers();
  let reads=0,message;
  historyBackup({
    $:id=>controls[id],run:(id,_,fn)=>controls[id]=fn,say:(_,text)=>message=text,
    window:{showDirectoryPicker:async()=>dir},dirty:()=>false,opened:()=>item,
    remoteFolders:async()=>[item],validFile:/\.md$/,fileUrl:()=>"/file",storeHeaders:()=>({}),
    timed:async(_, {signal})=>{
      reads++;
      started.resolve(signal);
      await new Promise((resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)));
    }
  });
  const done=controls.compareFiles();
  const signal=await started.promise;
  controls.stopBackup.onclick();
  await done;
  assert.ok(signal.aborted);
  assert.equal(reads,1);
  assert.match(message,/中止しました/);
  assert.equal(controls.stopBackup.hidden,true);
});
