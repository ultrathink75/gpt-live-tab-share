import test from "node:test";
import assert from "node:assert/strict";
import {fetchJson,UpstreamTimeout} from "../src/upstream.ts";
import {openPage,until} from "./fake-browser.mjs";

const limits = {enabled:true, day:"2026-12-21", scope:"user", usedSeconds:3000,maxMinutes:60,
  remainingSeconds:600, usedSessions:8,maxSessions:10, usedAI:5,maxAI:5};

test("利用枠は残り時間と回数を表示し、上限なし・D1未設定・障害を区別する",async()=>{
  const p=await openPage();
  const update=async data=>{p.st.limits=data; await p.$("quotaRefresh").onclick();};
  await update(limits);
  assert.match(p.$("quotaBars").textContent,/残り 10分00秒/);
  assert.match(p.$("quotaAlert").textContent,/残りは20%以下.*会話は残り2回.*上限に到達/);
  await update({...limits,scope:"global",maxMinutes:0,maxSessions:0,maxAI:0,remainingSeconds:null});
  assert.match(p.$("quotaTitle").textContent,/全員合計/);
  assert.equal(p.$("quotaAlert").textContent,"");
  assert.equal(p.$("liveQuota").hidden,true);
  assert.equal(p.$("quotaBars").querySelectorAll("progress:not([hidden])").length,0);
  await update({enabled:false,unavailable:true});
  assert.match(p.$("limitText").textContent,/復旧まで/);
  assert.equal(p.$("quotaBars").children.length,0);
  await update({enabled:false});
  assert.match(p.$("limitText").textContent,/D1 が未設定/);
});

test("利用時間の警告は残り時間に合わせ、後から増えた集計値で期限を延長しない",async()=>{
  const p=await openPage();
  p.st.limits={...limits,remainingSeconds:27,usedSeconds:3573};
  await p.start();
  try {
    await p.$("quotaRefresh").onclick();
    p.st.limits=limits;
    await p.$("quotaRefresh").onclick();
    assert.match(p.$("liveQuota").textContent,/残り 0分2/);
    assert.ok(await until(()=>p.$("warn").textContent.includes("今日の上限まで残り"),2200));
    assert.doesNotMatch(p.$("warn").textContent,/2 分/);
    assert.match(p.$("quotaCost").textContent,/今回の通話/);
  } finally {await p.finish();}
});

test("本文の途中で停止した外部応答も中断し、ログに本文や接続先を含めない",async t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:100});
  const logs=[];
  t.mock.method(console,"error",o=>logs.push(o));
  let cancelled=false, signal;
  const response = new Response(new ReadableStream({
    start(c){c.enqueue(new TextEncoder().encode("secret"));},
    cancel(){cancelled=true;}
  }));
  const result=fetchJson("session",async s=>{signal=s;return response;});
  await Promise.resolve();
  t.mock.timers.tick(20000);
  await assert.rejects(result,UpstreamTimeout);
  assert.equal(signal.aborted,true);
  assert.equal(cancelled,true);
  assert.deepEqual(logs,[{event:"upstream_timeout",operation:"session",elapsedMs:20000}]);
});

test("応答を返さないバインディングでも処理別の期限で復帰し、遅い成功だけを記録する",async t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:100});
  t.mock.method(console,"error",()=>{});
  const slow=[];
  t.mock.method(console,"warn",o=>slow.push(o));
  for (const [operation,ms] of [["models",8000],["access_keys",5000],["diary",150000],["history",150000]]) {
    const result=fetchJson(operation,()=>new Promise(()=>{}));
    t.mock.timers.tick(ms);
    await assert.rejects(result,UpstreamTimeout);
  }
  const result=await fetchJson("models",async()=>{
    t.mock.timers.tick(3500);
    return Response.json({private:"secret"});
  });
  assert.equal(result.data.private,"secret");
  assert.deepEqual(slow,[{event:"upstream_slow",operation:"models",status:200,elapsedMs:3500}]);
});

test("再接続で上流が時間切れになった場合、接続要求を繰り返さず終了する",async()=>{
  const p=await openPage();
  await p.start();
  try {
    p.st.sessionMode="timeout";
    p.drop();
    assert.ok(await until(()=>!p.$("start").disabled && p.st.sessions.length>=2,3500));
    assert.equal(p.st.sessions.length,2);
    assert.match(p.$("status").textContent,/時間切れ/);
    assert.equal(p.st.mics.at(-1).readyState,"ended");
  } finally {await p.finish();}
});
