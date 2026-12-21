import { folders } from "./folders-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { accessEnv, accessHeaders } from "./access-fixture.mjs";
import worker from "../src/index.ts";
import { openPage } from "./fake-browser.mjs";

const origin = "https://coach.test";
const headers = { Origin:origin, ...accessHeaders({sub:"test-person"}) };
const request = (path, body, env = {}, extra = {}) => worker.fetch(
  new Request(origin + "/api/" + path, {
    method: body == null ? "GET" : path.startsWith("store/mpu-part") ? "PUT" : "POST",
    headers:{...headers, ...extra}, body, duplex:"half",
  }), {...accessEnv, FOLDERS:folders(env.STORE), ...env});
const session = JSON.stringify({sdp:"m=video"});
const diary = JSON.stringify({transcript:[{who:"you",text:"入力内容"}]});
const manual = JSON.stringify({kind:"manual",material:"資料"});
const usage = JSON.stringify({rid:crypto.randomUUID()});
const storeHeaders = async STORE => ({
  "X-Store-Prefix":encodeURIComponent((await (await request("config",null,{STORE})).json()).storePrefix),
});
const file = "store/put?name=20261220-111111/transcript.md";
const part = "store/mpu-part?name=20261220-111111/recording-01.webm&uploadId=private-id&part=1";

test("JSON の上限は文字数でなく UTF-8 バイト数。分割受信で上限ちょうどまで許可", async () => {
  const make = n => JSON.stringify({rid:crypto.randomUUID(),reason:"あ".repeat(n)});
  assert.equal((await request("usage",make(1500))).status,413);
  const body = Buffer.from(make(1000).padEnd(4096-2000));
  assert.equal(body.length,4096);
  const stream = new ReadableStream({start(c) {
    for (const byte of body) c.enqueue(Uint8Array.of(byte));
    c.close();
  }});
  assert.equal((await request("usage",stream)).status,200);
  const tooLarge = await request("usage",Buffer.concat([body,Buffer.from(" ")]),{},{"Content-Length":"1"});
  assert.equal(tooLarge.status,413);
  assert.equal((await tooLarge.json()).maxBytes,4096);
  const invalid = Buffer.concat([Buffer.from('{"rid":"'+JSON.parse(usage).rid+'","reason":"'),Buffer.from([255]),Buffer.from('"}')]);
  assert.equal((await request("usage",invalid)).status,400);
  assert.equal((await request("usage","{")).status,400);
  assert.equal((await request("usage",new ReadableStream({pull(c){ c.error(new Error("private")); }}))).status,400);
});

test("宣言された容量と実測値のどちらが超過しても入力を中断し、外部へ送らない", async () => {
  let calls = 0;
  const STORE = {head:async()=>null,put(){calls++;},resumeMultipartUpload:()=>({uploadPart(){calls++;}})};
  const env = {STORE, OPENAI:{fetch(){calls++;}}};
  const auth = await storeHeaders(STORE);
  for (const [path,limit] of [["session",96*1024],["usage",4096],["diary",1024**2],["history/ai",512*1024],
    ["history/delete",256*1024],["store/mpu-complete?name=a/a.webm&uploadId=id",1024**2],[file,5*1024**2],[part,10*1024**2]]) {
    for (const declared of [false,true]) {
      let pulls = 0, cancelled = false;
      const stream = new ReadableStream({
        pull(c) { c.enqueue(new Uint8Array(++pulls === 1 ? limit : 1)); },
        cancel(){ cancelled = true; }
      }, {highWaterMark:0});
      const res = await request(path,stream,env,declared ? {...auth,"Content-Length":String(limit+1)} : auth);
      assert.equal(res.status,413,path);
      assert.equal(cancelled,true);
      assert.equal(pulls,declared ? 0 : 2);
    }
  }
  assert.equal(calls,0);
});

test("R2 の文字ファイル 5 MiB と録画パート 10 MiB は上限まで正しく保存する",async () => {
  let stored;
  const STORE = {
    head:async()=>null,
    async put(key,bytes){stored=bytes;return {etag:"v1"};},
    resumeMultipartUpload:()=>({async uploadPart(partNumber,bytes){stored=bytes;return {partNumber,etag:"v2"};}}),
  };
  const auth = await storeHeaders(STORE);
  for (const [path,size] of [[file,5*1024**2],[part,10*1024**2],[part,17]]) {
    const body = new Uint8Array(size);
    body[size-1]=77;
    const res = await request(path,body,{STORE},auth);
    assert.equal(res.status,200);
    assert.equal((await res.json()).size,size);
    assert.equal(stored.byteLength,size);
    assert.equal(stored.at(-1),77);
  }
});

test("エラー本文を読み込まず、Worker ログや利用者向けエラーに例外・保存先・応答内容を含めない",async t => {
  const logs = [];
  for (const name of ["error","warn","log"]) t.mock.method(console,name,(...args)=>logs.push(args));
  const secret = "private_payload";
  const check = async (result,status) => {
    assert.equal(result.status,status);
    assert.doesNotMatch(await result.text(),/private_payload|private-id|20261220-111111/);
  };
  for (const [path,body] of [["session",session],["check",null],["history/ai",manual],["diary",diary]]) {
    let cancelled=false, reads=0;
    const OPENAI = {fetch:async()=>new Response(new ReadableStream({
      pull(c){reads++;c.enqueue(Buffer.from(secret));c.close();},cancel(){cancelled=true;}
    },{highWaterMark:0}),{status:400})};
    await check(await request(path,body,{OPENAI}),path==="check"?200:400);
    assert.equal(reads,0);
    assert.ok(cancelled);
    await check(await request(path,body,{OPENAI:{fetch:async()=>new Response(secret)}}),502);
  }
  for (const code of ["openai_exchange_denied",secret,"constructor"]) {
    const res=await request("check",null,{OPENAI:{fetch(){throw new Error(code+": "+secret);}}});
    const data = await res.json();
    assert.equal(data.code,code==="openai_exchange_denied"?code:"unknown");
    assert.ok(!JSON.stringify(data).includes(secret));
  }
  const fail = () => {throw new Error(secret);};
  const STORE = {head:async()=>null,put:fail};
  await check(await request(file,"本文",{STORE},await storeHeaders(STORE)),500);
  await check(await request("usage",usage,{DB:{prepare:fail}}),503);
  await check(await request("history",null,{STORE:{list:fail}}),500);
  assert.match(JSON.stringify(logs),/upstream_error/);
  assert.doesNotMatch(JSON.stringify(logs),/private_payload|private-id|20261220-111111|test-person|transcript.md/);
});

test("開発者ログには許可したイベント名だけを表示し、オフにすると消去する",async () => {
  const p = await openPage();
  await p.start();
  assert.equal(p.$("log").textContent,"");
  const toggle = checked => {
    p.$("devMode").checked=checked;
    p.$("devMode").dispatchEvent(new p.window.Event("change"));
  };
  toggle(true);
  const send = data => p.st.connections[0].channel.dispatchEvent(new MessageEvent("message",{data}));
  send(JSON.stringify({type:"response.event",event:{type:"response.completed",text:"private_payload"}}));
  send(JSON.stringify({type:"private_payload"}));
  send("private_payload");
  p.say("private_payload");
  assert.match(p.$("log").textContent,/response.event/);
  assert.doesNotMatch(p.$("log").textContent,/private_payload/);
  toggle(false);
  assert.equal(p.$("log").textContent,"");
  await p.finish();
});

test("ごみ箱の会話には録画の断片を追加せず、中止だけは許可する", async()=>{
  let sent=0, aborted=0;
  const STORE={head:async()=>({customMetadata:{state:"trash"}}),
    resumeMultipartUpload:()=>({uploadPart(){sent++;},abort(){aborted++;}})};
  const auth=await storeHeaders(STORE);
  const res=await request(part,"video",{STORE},auth);
  assert.equal(res.status,409);
  assert.equal((await res.json()).code,"FOLDER_TRASHED");
  assert.equal(sent,0);
  assert.equal((await request(part.replace("mpu-part","mpu-abort"),"",{STORE},auth)).status,200);
  assert.equal(aborted,1);
});
