import {test} from "node:test";
import assert from "node:assert/strict";
import {openPage,until,MB} from "./fake-browser.mjs";
import {createDiagnostics} from "../../public/diagnostics.mjs";

async function report(p) {
  p.$("saveHealth").click();
  return JSON.parse(await p.st.downloads.at(-1).text());
}

test("設定の確認は認証切れ・保存先変更を区別し、送信や設定の上書きをしない",async()=>{
  const p = await openPage({prefix:"private-user/"});
  const calls = [];
  p.st.respond = (url,init)=>{
    calls.push([url.pathname,init.method ?? "GET"]);
    if (calls.length===1) return new Response("private",{status:401,headers:{"X-Access-Login":"required"}});
    if (calls.length===2) return Response.json({store:true,storePrefix:"other/"});
  };
  const check = () => p.$("probeHealth").onclick();
  await check();
  assert.match(p.$("healthResult").textContent,/ログインが必要/);
  await check();
  assert.match(p.$("healthResult").textContent,/保存先が変更/);
  await check();
  assert.match(p.$("healthResult").textContent,/書き込みは試していません/);
  assert.deepEqual(calls,Array(3).fill(["/api/config","GET"]));
  assert.deepEqual((await report(p)).events.map(e=>e.cause),["response","STORE_CHANGED","access"]);
  assert.ok(p.$("netAlert").classList.contains("hidden"));
});

test("R2保存の障害と復旧が残り、診断結果に本文・保存先・応答内容を含めない",async()=>{
  const p = await openPage({prefix:"private-prefix/"});
  await p.start();
  p.say("社外秘の会話");
  let attempts=0;
  p.st.respond = url=>{
    if (url.pathname==="/api/store/put" && attempts++===0)
      return Response.json({error:"private-error",code:"private-code"},{status:503});
  };
  await p.finish();
  assert.ok(await until(()=>p.st.puts.length===1,3500));
  const data = await report(p);
  assert.deepEqual(data.events.map(x=>[x.stage,x.cause,x.status]),[["put","saved",null],["put","server",503]]);
  assert.doesNotMatch(JSON.stringify(data)+p.$("health").textContent,/private-|社外秘|transcript\.md|rid1|mock-recording/);
  p.$("clearHealth").click();
  assert.equal((await report(p)).events.length,0);
  assert.equal(p.st.puts.length,1);
});

test("録画の保存結果が不正なら字幕が成功しても動画の復旧とは表示しない",async()=>{
  const p = await openPage({rec:true});
  await p.start();
  p.st.resultSize = 3;
  p.st.recorders[0].emit(MB);
  await p.finish();
  assert.ok(await until(()=>p.st.completed.length===1,1000));
  const data = await report(p);
  assert.deepEqual(data.events.map(e=>e.cause),["invalid"]);
  assert.equal(data.events[0].stage,"mpu-complete");
  assert.equal(p.asksBeforeClose(),true);
  p.$("clearHealth").click();
  assert.equal(p.asksBeforeClose(),true);
  assert.ok(p.$("savedList").querySelector("button"));
});

test("通話が切れて復帰した時刻を記録する",async()=>{
  const p = await openPage();
  await p.start();
  p.drop();
  assert.ok(await p.reconnected());
  assert.deepEqual((await report(p)).events.filter(e=>e.stage==="rtc").map(e=>e.cause),["recovered","disconnected"]);
  await p.finish();
});

test("過去40件に制限し、同じ対象の連続失敗をまとめて別の会話の成功とは区別する",async()=>{
  const p = await openPage();
  let file;
  const health=createDiagnostics({
    document:p.window.document,navigator:{onLine:true},snapshot:()=>({}),download:blob=>file=blob
  });
  const session={}, other={};
  for(let n=0;n<45;n++) health.fail("put",{status:n%2 ? 429 : 413},session,"secret.md");
  health.fail("put",{status:413},session,"secret.md");
  health.ok("put",other,"secret.md");
  health.ok("put",session,"another.md");
  p.$("saveHealth").click();
  const data=JSON.parse(await file.text());
  assert.equal(data.events.length,40);
  assert.equal(data.events[0].count,2);
  assert.equal(data.events[0].cause,"size");
  health.ok("put",session,"secret.md");
  assert.match(p.$("healthSummary").textContent,/保存を確認/);
});

test("PCへの書き込み失敗と異なるサービスの認証エラーを区別する",async()=>{
  const p=await openPage({rec:true,folder:true});
  await p.start();
  p.st.folderWriteFails=true;
  p.st.diaryStatus=401;
  p.st.recorders[0].emit(128);
  p.say("発話");
  p.$("makeDiary").click();
  assert.ok(await until(()=>/サービスの認証エラー/.test(p.$("healthList").textContent),1000));
  await p.finish();
  const data=await report(p);
  assert.ok(data.events.some(e=>e.stage==="local" && e.cause==="disk"));
  assert.ok(data.events.some(e=>e.stage==="diary" && e.cause==="auth"));
  assert.ok(!data.events.some(e=>e.cause==="access"));
});

test("完全削除とごみ箱を区別し、サーバーのエラー本文を診断画面に渡さない",async()=>{
  for (const code of ["FOLDER_PURGED","FOLDER_TRASHED"]) {
    const p = await openPage();
    p.st.respond = url=>url.pathname==="/api/store/put" ? Response.json({code,error:"private-message"},{status:409}) : null;
    await p.start();
    p.say("text");
    await p.finish();
    assert.ok(await until(()=>p.st.downloads.length===0 && p.$("healthList").children.length>0,1000));
    const row = (await report(p)).events[0];
    assert.equal(row.cause,code);
    assert.equal(row.target,"文字起こし");
    assert.doesNotMatch(p.$("healthList").textContent,/private-message/);
    assert.match(p.$("healthList").textContent,code==="FOLDER_PURGED" ? /完全削除済み/ : /ごみ箱/);
  }
});

test("確認ボタンの連打を抑止し、ログインHTMLを受けても設定取得成功にしない",async()=>{
  const p=await openPage();
  let attempts=0;
  const hold = Promise.withResolvers();
  p.st.respond = async url=>{
    if(url.pathname!=="/api/config") return;
    attempts++;
    await hold.promise;
    return new Response("<html>Login</html>");
  };
  const first=p.$("probeHealth").onclick();
  await p.$("probeHealth").onclick();
  hold.resolve();
  await first;
  assert.equal(attempts,1);
  assert.equal(p.$("probeHealth").disabled,false);
  assert.match(p.$("healthResult").textContent,/通信またはログイン/);
});

test("映像の推移は最大100件・5分に収め、欠測や再接続を線で結ばず、識別情報を出さない",async()=>{
  const p = await openPage();
  let file;
  const health = createDiagnostics({document:p.window.document,navigator:{onLine:true},
    snapshot:()=>({}),download:blob=>file=blob});
  const read = async()=>{
    p.$("saveHealth").click();
    return JSON.parse(await file.text()).videoTrend;
  };
  const start=Date.now()-600000;
  for(let n=0;n<200;n++) health.videoSample(start+n*3000,{fps:n,ssrc:42,address:"secret",cpuLimited:false},{drawMs:2,label:"secret"});
  const data=await read();
  assert.equal(data.length,100);
  assert.deepEqual(data[0],{time:start+300000,fps:100,drawMs:2,cpuLimited:false});
  assert.doesNotMatch(JSON.stringify(data),/secret|ssrc|address|label/);
  health.videoSample(start+900000,{fps:0});
  assert.equal((await read()).length,1);
  health.videoSample(start+903000,{fps:6});
  health.videoSample(start+906000,{fps:NaN,lossPercent:0});
  health.videoSample(start+909000,{fps:3});
  health.videoSample(start+912000,{fps:7},null,true);
  health.refresh();
  assert.match(p.$("trendSummary").textContent,/最小 0 ・ 最大 7 fps（4件）/);
  const path=p.$("trendPath").getAttribute("d");
  assert.equal(path.match(/M/g).length,3);
  assert.equal(path.match(/L/g).length,1);
  p.$("trendMetric").value="drawFps";
  p.$("trendMetric").onchange();
  assert.match(p.$("trendSummary").textContent,/測定値はありません/);
  assert.equal(p.$("trendChart").hidden,true);
  health.resetVideo();
  assert.deepEqual(await read(),[]);
  assert.equal(p.$("videoTrend").hidden,true);
  const now=Date.now()-1000;
  health.videoSample(now,{fps:5});
  assert.equal(p.$("clearHealth").disabled,false);
  p.$("clearHealth").click();
  health.videoSample(now,{fps:6});
  assert.deepEqual(await read(),[]);
  assert.equal(p.$("clearHealth").disabled,true);
});
