import test from "node:test";
import assert from "node:assert/strict";
import {openPage, until} from "./fake-browser.mjs";
import {writeText} from "../../public/local-io.mjs";

test("録画準備の期限後はメモリに切り替え、遅れて開いたファイルを破棄",async()=>{
  const p=await openPage({rec:true,r2:false,folder:true});
  const late=Promise.withResolvers();
  p.st.beforeOpen=name=>name.endsWith(".webm") && late.promise;
  await p.start();
  assert.match(p.$("recordTime").textContent,/準備中/);
  assert.ok(await until(()=>p.st.recorders.length,1500));
  late.resolve();
  p.st.recorders[0].emit(321);
  await p.finish();
  assert.match(p.st.abortedFile,/webm/);
  assert.match(p.$("resultFiles").textContent,/ダウンロード待ち/);
});
for(const phase of ["beforeClose","beforeWrite"]) test("録画の "+phase+" 停滞時にも R2 保存を先に報告",async()=>{
  const p=await openPage({rec:true,r2:true,folder:true});
  const late=Promise.withResolvers();
  p.st[phase]=name=>name.endsWith(".webm") && late.promise;
  await p.start();
  p.st.recorders[0].emit(321);
  await p.finish();
  const status=()=>p.$("resultFiles").textContent;
  assert.match(status(),/webm \/ R2　保存済み/);
  const expected=phase==="beforeClose"?/保存結果未確認/:/保存エラー/;
  assert.ok(await until(()=>expected.test(status()),1500));
  late.resolve();
  await Promise.resolve();
  assert.match(status(),expected);
});
test("確定待ちの文字起こしを別の版で上書きしない",async()=>{
  const late=Promise.withResolvers();
  let opens=0;
  const dir=async()=>({getFileHandle:async()=>({createWritable:async()=>{
    opens++;
    return {write:async()=>{},close:()=>late.promise};
  }})});
  const session={};
  const save=()=>writeText(fn=>setTimeout(fn,10),dir,session,"transcript.md","本文");
  await assert.rejects(save(),{uncertain:true});
  await assert.rejects(save(),{uncertain:true});
  assert.equal(opens,1);
  late.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  await save();
  assert.equal(opens,2);
});

test("録画準備を中止すると、遅いフォルダが応答しても録画は始まらない",async()=>{
  const p=await openPage({rec:true,r2:false,folder:true});
  const late=Promise.withResolvers();
  p.st.beforeOpen=()=>late.promise;
  await p.start();
  p.$("rec").click();
  assert.match(p.$("recordTime").textContent,/録画停止/);
  late.resolve();
  assert.ok(await until(()=>p.st.abortedFile,1000));
  assert.equal(p.st.recorders.length,0);
  await p.finish();
});
