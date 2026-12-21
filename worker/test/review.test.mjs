import {test} from "node:test";
import assert from "node:assert/strict";
import {openPage,MB,until,sleep} from "./fake-browser.mjs";
import {searchIndex} from "../../public/history-core.mjs";
import {previewMatcher} from "../../public/search-text.mjs";

test("全半角の混在・複数語と記号の原文位置",()=>{
  const transcript="㍍ ｶﾞｲﾄﾞ ｶﾒﾗ Ｅｘｃｅｌ　で１０分後に保存 ｛｝ a{1}";
  const index=searchIndex(),items=[{transcript}];
  for (const q of ["excel","カメラ","10分","excel 保存","保存　Excel"]) assert.equal(index(items,q).length,1);
  assert.equal(index(items,"Excel 削除").length,0);
  const find=previewMatcher(transcript);
  for(const [q,text] of [["{","｛"],["}","｝"],["｛","｛"],["a{1}","a{1}"],["ガイド","ｶﾞｲﾄﾞ"],["メートル","㍍"]]) {
    assert.equal(transcript.slice(...find(q)[0]),text);
  }
  assert.equal(find("excel 保存").length,2);
});

for (const r2 of [true,false]) test((r2?"R2":"PC")+"のみで時間分割オフでも400MiBを超えて継続",async()=>{
  const p=await openPage({rec:true,r2,folder:!r2});
  p.$("split").value="0";
  await p.start();
  const part=new Blob([new Uint8Array(8*MB)]);
  for(let i=1;i<=2;i++){
    for(let n=0;n<25;n++) p.st.recorders.at(-1).ondataavailable({data:part});
    assert.ok(await until(()=>p.st.recorders.length===i+1 &&
      (r2?p.st.completed.length:p.st.closedFiles.filter(f=>f.endsWith(".webm")).length)===i,2000));
  }
  assert.equal(p.st.recorders.at(-1).state,"recording");
  if(r2) assert.deepEqual(p.st.completed.map(x=>x.parts),[25,25]);
  else p.st.folderWriteFails=true;
  p.st.recorders.at(-1).emit(200);
  await p.finish();
  if(!r2){
    assert.equal(p.st.closedFiles.filter(f=>f.endsWith(".webm")).length,2);
    assert.match(p.$("resultFiles").textContent,/ダウンロード待ち/);
  }
});

async function pcCopy() {
  const p=await openPage({rec:true,folder:true,userId:"alice"});
  p.window.confirm=()=>true;
  p.st.respond=url=>url.pathname.endsWith("mpu-create")?Response.json({error:"停止"},{status:403}):null;
  await p.start();
  p.st.recorders[0].emit(30*MB);
  await p.finish();
  assert.match(p.$("resultFiles").textContent,/フォルダ　保存済み/);
  assert.match(p.$("resultFiles").textContent,/R2に再送信/);
  return p;
}
test("PCからの再送で4番だけ503を受けると同じ番号だけを再送し、完了応答の喪失にも対応",async()=>{
  const p=await pcCopy(),calls=[];
  let failed=false;
  p.st.completeFailures=1;
  p.st.respond=url=>{
    if(!url.pathname.endsWith("mpu-part")) return;
    const part=Number(url.searchParams.get("part"));
    calls.push(part);
    if(part===4 && !failed) {failed=true;return Response.json({},{status:503});}
  };
  p.$("resultFiles").querySelector("button").click();
  assert.ok(await until(()=>p.$("manualTransfers").textContent.includes("再試行 1 回"),1500));
  assert.ok(await until(()=>p.st.completed.length===1,3000));
  assert.deepEqual(calls,[1,2,3,4,4]);
  assert.equal(p.st.aborted,0);
  assert.match(p.$("resultFiles").textContent,/webm \/ R2　保存済み/);
  assert.equal(p.$("manualTransfers").children.length,0);
});
test("PCファイル変更時は再送せず、再試行待ちを中止しても保存内容は残る",async()=>{
  const p=await pcCopy();
  p.st.localModified=2;
  p.$("resultFiles").querySelector("button").click();
  assert.ok(await until(()=>p.$("recoveryStatus").textContent.includes("変更された"),1000));
  p.st.localModified=1;
  p.st.respond=null;
  p.st.partFails=()=>true;
  p.$("resultFiles").querySelector("button").click();
  assert.ok(await until(()=>p.$("manualTransfers").textContent.includes("再試行待ち"),1500));
  p.$("manualTransfers").querySelector("button").click();
  assert.ok(await until(()=>p.st.aborted===1,1000));
  assert.equal(p.st.completed.length,0);
  assert.match(p.$("resultFiles").textContent,/R2に再送信/);
});
test("PCだけに保存できた文字起こしも結果画面から再送信する",async()=>{
  const p=await openPage({folder:true,userId:"alice"});
  p.window.confirm=()=>true;
  p.st.respond=url=>url.pathname.endsWith("/put")?Response.json({},{status:403}):null;
  await p.start();
  p.say("文字起こしの再送");
  await p.finish();
  p.st.respond=null;
  p.$("resultFiles").querySelector("button").click();
  await sleep(80);
  assert.match(p.st.puts[0].body,/文字起こしの再送/);
  assert.match(p.$("resultFiles").textContent,/transcript.md \/ R2　保存済み/);
});

test("オフラインの再送信は復帰通知を待ち、待機中も中止できる",async()=>{
  const {retryStep}=await import("../../public/resend.mjs");
  const win=new EventTarget();
  win.navigator={onLine:false};
  for(const cancel of [false,true]){
    const ctl=new AbortController();
    let count=0;
    const result=retryStep(async()=>{
      if (++count===1) throw Object.assign(new Error(),{network:true});
      return "ok";
    },ctl.signal,()=>{},win);
    await sleep(550);
    assert.equal(count,1);
    if(cancel){
      ctl.abort();
      await assert.rejects(result,{name:"AbortError"});
    }else{
      win.navigator.onLine=true;
      win.dispatchEvent(new Event("online"));
      assert.equal(await result,"ok");
      win.navigator.onLine=false;
    }
  }
});

test("静かにして・次はどこは送信できた時だけ反映し、音声の頻繁な切り替えは読み上げない",async()=>{
  const p=await openPage();
  await p.start();
  const channel=p.st.connections[0].channel;
  const send=channel.send;
  const fail=()=>{throw new Error("closed");};
  channel.send=fail;
  p.$("quiet").click();
  assert.equal(p.$("quiet").getAttribute("aria-pressed"),"false");
  assert.match(p.$("warn").textContent,/指示を送信できません/);
  channel.send=send;
  p.$("quiet").click();
  assert.equal(p.$("warn").classList.contains("show"),false);
  channel.send=fail;
  p.$("next").click();
  await sleep(10);
  assert.equal(p.$("quiet").getAttribute("aria-pressed"),"true");
  assert.doesNotMatch(p.window.document.body.textContent,/「次はどこ？」と聞きました/);
  channel.send=send;
  p.$("next").click();
  await sleep(10);
  assert.equal(p.$("quiet").getAttribute("aria-pressed"),"false");
  assert.match(p.window.document.body.textContent,/「次はどこ？」と聞きました/);
  assert.equal(p.$("stateChip").hasAttribute("role"),false);
  p.$("mute").click();
  assert.match(p.$("micAnnouncement").textContent,/ミュートしました/);
  p.$("mute").click();
  assert.match(p.$("micAnnouncement").textContent,/解除/);
  await p.finish();
});
