import { folders } from "./folders-fixture.mjs";
// Access の鍵の交代と、利用記録（D1）。D1 の代わりに SQLite を使う
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import worker from "../src/index.ts";

const pair = (kid) => ({ kid, ...generateKeyPairSync("rsa", { modulusLength: 2048 }) });
const A = pair("a"), B = pair("b"), unknown = pair("c");
let published = [A], fetched = 0;
mock.method(globalThis, "fetch", async () => {
  fetched++;
  return Response.json({ keys: published.map((k) => ({ ...k.publicKey.export({ format: "jwk" }), kid: k.kid })) });
});
const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
function token(k, sub) {
  const data = encode({ alg: "RS256", kid: k.kid }) + "." + encode({ iss: "https://t.test", aud: ["x"], sub, exp: Date.now() / 1000 + 3600 });
  return data + "." + sign("sha256", Buffer.from(data), k.privateKey).toString("base64url");
}
let upstream = 200;
const env = {
  ADMIN_USER_IDS: createHash("sha256").update(JSON.stringify(["t.test","u"])).digest("hex"),
  ACCESS_TEAM_DOMAIN: "t.test", ACCESS_AUD: "x",
  OPENAI: { fetch: async (url) => upstream !== 200 ? new Response("{}", { status: upstream })
    : Response.json(url.endsWith("/sessions") ? { session: { id: "s" }, transport: { sdp: "v" } } : { output: [{ content: [{ type: "output_text", text: "回答" }] }] }) },
};
async function call(path, { body, key = A, sub = "u", headers = {}, ...extra } = {}) {
  const res = await worker.fetch(new Request("https://c.test" + path, {
    method: body ? "POST" : "GET", headers: { Origin: "https://c.test", "Cf-Access-Jwt-Assertion": token(key, sub), ...headers }, body: body && JSON.stringify(body),
  }), { ...env, FOLDERS:folders(extra.STORE), ...extra });
  return { status: res.status, body: await res.json() };
}
function database() {
  const sq = new DatabaseSync(":memory:");
  sq.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const statement = (q, args = []) => ({
    bind: (...next) => statement(q, next),
    run: async () => ({ meta: { changes: Number(sq.prepare(q).run(...args).changes) } }),
    first: async () => sq.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sq.prepare(q).all(...args) }),
  });
  return { sq, DB: { prepare: (q) => statement(q) } };
}
const broken = { prepare: () => ({ bind() { return this; }, run: async () => { throw new Error("D1_ERROR"); }, first: async () => { throw new Error("D1_ERROR"); }, all: async () => { throw new Error("D1_ERROR"); } }) };
const talk = (previousRid) => ({ sdp: "m=video", previousRid });
const silent = (t) => t.mock.method(console, "error", () => {});

test("Access の鍵が交代したら取り直し、知らない鍵では取り直しを繰り返さない", async (t) => {
  let shift = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + shift);
  assert.equal((await call("/api/config")).status, 200);
  published = [B, A];
  shift = 11_000;
  assert.equal((await call("/api/config", { key: B })).status, 200);
  assert.equal(fetched, 2);
  for (let i = 0; i < 3; i++) assert.equal((await call("/api/config", { key: unknown })).status, 401);
  assert.equal(fetched, 2);
  assert.equal((await call("/api/config")).status, 200, "まだ公開されている前の鍵も通す");
});

test("D1 の障害時には新規の会話・AI処理を停止し、上限の取得失敗を知らせる", async (t) => {
  silent(t);
  const started = await call("/api/session", { body: talk(crypto.randomUUID()), DB: broken });
  assert.equal(started.status, 503);
  assert.equal((await call("/api/limits", { DB: broken })).body.unavailable, true);
  assert.equal((await call("/api/usage", { DB: broken, body: { rid: crypto.randomUUID() } })).status, 503);
  assert.equal((await call("/api/admin/summary", { DB: broken })).status, 503);
  assert.equal((await call("/api/history/ai", { DB: broken, body: { kind: "manual", material: "記録" } })).status, 503);
});

test("つなぎ直しは回数に数えず、回数の上限でも断らない。時間は数える", async () => {
  const { sq, DB } = database();
  const opts = { DB, DAILY_MAX_SESSIONS: "2", DAILY_MAX_MINUTES: "10" };
  let last = (await call("/api/session", { ...opts, body: talk() })).body;
  last = (await call("/api/session", { ...opts, body: talk(last.rid) })).body;
  assert.equal(last.limits.usedSessions, 1);
  last = (await call("/api/session", { ...opts, body: talk() })).body;
  assert.equal(last.limits.usedSessions, 2);
  const again = await call("/api/session", { ...opts, body: talk(last.rid) });
  assert.equal(again.status, 201, "上限ちょうどの会話もつなぎ直せる");
  assert.equal((await call("/api/session", { ...opts, body: talk() })).status, 429);
  assert.equal((await call("/api/session", { ...opts, body: talk(crypto.randomUUID()) })).status, 429, "知らない rid は続きと認めない");
  assert.equal((await call("/api/admin/summary", opts)).body.days[0].sessions, 2);
  await call("/api/usage", { ...opts, body: { rid: again.body.rid, seconds: 600 } });
  assert.equal((await call("/api/session", { ...opts, body: talk(again.body.rid) })).status, 429, "時間の上限はつなぎ直しにも効く");
  sq.exec("UPDATE sessions SET seconds = 0, last_seen = 0");
  assert.equal((await call("/api/session", { ...opts, body: talk(again.body.rid) })).status, 429, "古い会話は続きと認めない");
});

test("AI 検索と手順書の作成を 1 日の回数で止め、失敗と会話は数えない", async () => {
  const { DB } = database();
  const opts = { DB, DAILY_MAX_AI: "2" };
  const ask = () => call("/api/history/ai", { ...opts, body: { kind: "search", question: "質問", material: "記録" } });
  upstream = 500;
  assert.equal((await ask()).status, 500);
  upstream = 200;
  assert.deepEqual([(await ask()).status, (await ask()).status, (await ask()).status], [200, 200, 429]);
  const summary = (await call("/api/admin/summary", opts)).body;
  assert.deepEqual([summary.limits.usedSessions, summary.sessions.length], [0, 0]);
  assert.equal((await call("/api/session", { ...opts, body: talk() })).status, 201);
});

test("同時リクエストでも会話と履歴AIを各1回に制限する", async () => {
  const { DB, sq } = database();
  let calls = 0;
  const options = { DB, DAILY_MAX_AI: "1", DAILY_MAX_SESSIONS: "1", OPENAI: {
    async fetch(url) {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 40));
      return env.OPENAI.fetch(url);
    }
  }};
  for (const [url, body] of [["/api/session", talk()], ["/api/history/ai", {kind:"manual", material:"説明"}]]) {
    const run = () => call(url, { ...options, body });
    const responses = await Promise.all([run(), run()]);
    assert.deepEqual(responses.map(x => x.status).sort(), [url === "/api/session" ? 201 : 200, 429]);
  }
  assert.equal(calls, 2);
  assert.equal(sq.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 2);
});

test("会話の作成に失敗したときは予約を戻す", async t => {
  silent(t);
  const { DB } = database();
  const opts = { DB, DAILY_MAX_SESSIONS: "1", body: talk() };
  const failure = {fetch: async () => Response.json({}, {status: 503})};
  assert.equal((await call("/api/session", {...opts, OPENAI: failure})).status, 503);
  assert.equal((await call("/api/session", opts)).status, 201);
});

test("作業日記も AI の回数に数え、失敗した呼び出しは数えない", async (t) => {
  silent(t);
  const { sq, DB } = database();
  const extra = { DB, DAILY_MAX_AI: "1" };
  const body = { transcript: [{ who: "you", time: "10:00", text: "設定" }] };
  const count = () => sq.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'ai'").get().n;
  upstream = 500;
  try { assert.equal((await call("/api/diary", { body, ...extra })).status, 500); } finally { upstream = 200; }
  assert.equal(count(), 0);
  await call("/api/diary", { body, ...extra });
  assert.equal(count(), 1);
  const blocked = await call("/api/diary", { body, ...extra });
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /作業日記/);
});

test("録画の仕上げが済んでいて返事だけが届かなかったとき、送り直しを成功にする", async (t) => {
  silent(t);
  const recordingId = crypto.randomUUID();
  const STORE = {
    head: async key => key.endsWith("/.history") ? null : ({ size: 5, customMetadata: { recordingId } }),
    resumeMultipartUpload: () => ({ complete: async () => { throw new Error("NoSuchUpload"); } }),
  };
  const headers = { "X-Store-Prefix": encodeURIComponent((await call("/api/config", { STORE })).body.storePrefix) };
  const path = "/api/store/mpu-complete?uploadId=u&name=20261220-101010/recording-01.mp4";
  const finish = extra => call(path, { headers, STORE, body: { parts: [{partNumber:1, etag:"e"}], recordingId, size:5, ...extra } });
  const ok = await finish({});
  assert.deepEqual([ok.status, ok.body.size, ok.body.recordingId], [200, 5, recordingId]);
  assert.equal((await finish({size:9})).status, 409);
  assert.equal((await finish({recordingId:crypto.randomUUID()})).status, 409);
  assert.equal((await finish({recordingId:undefined})).status, 400);
});

test("Access のログイン切れにだけ印を付ける", async () => {
  const res = await worker.fetch(new Request("https://c.test/api/limits"), env);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("X-Access-Login"), "required");
});

test("管理者を明示したときだけ管理ページと全体集計を許可する", async () => {
  for (const path of ["/admin","/admin.html","/admin/","/%61dmin.html","/api/admin/summary"]) {
    assert.equal((await call(path,{ADMIN_USER_IDS:""})).status,403);
    assert.equal((await call(path,{sub:"other",headers:{"X-User-Id":env.ADMIN_USER_IDS}})).status,403);
  }
  const user = (await call("/api/config",{sub:"other"})).body;
  assert.equal(user.admin,false);
  assert.equal((await call("/api/config",{sub:"other",ADMIN_USER_IDS:env.ADMIN_USER_IDS+", "+user.userId})).body.admin,true);
  assert.equal((await call("/api/admin/summary")).status,200);
});

test("会話・AI回数・利用時間・再接続を利用者ごとに分離し、全体共通にも切り替えられる", async () => {
  const {DB} = database();
  const opts = {DB,DAILY_MAX_SESSIONS:"1",DAILY_MAX_AI:"1",DAILY_MAX_MINUTES:"1"};
  const start = (sub,rid) => call("/api/session",{...opts,sub,body:talk(rid)});
  const alice = await start("alice");
  const rid = alice.body.rid;
  assert.equal((await call("/api/usage",{DB,sub:"bob",body:{rid,seconds:60}})).status,404);
  assert.equal((await start("bob")).status,201);
  assert.equal((await start("bob",rid)).status,429);
  assert.equal((await start("alice",rid)).status,201);
  assert.equal((await start("alice",rid)).status,429);
  await call("/api/usage",{DB,sub:"alice",body:{rid,seconds:60}});
  for (const sub of ["alice","bob"]) {
    const ask = () => call("/api/history/ai",{...opts,sub,body:{kind:"manual",material:"作業"}});
    assert.equal((await ask()).status,200);
    assert.equal((await ask()).status,429);
    const l = (await call("/api/limits",{...opts,sub})).body;
    assert.deepEqual([l.usedSeconds,l.usedSessions,l.usedAI],[sub==="alice"?60:0,1,1]);
  }
  const summary = (await call("/api/admin/summary",opts)).body;
  assert.deepEqual([summary.limits.usedSessions,summary.days[0].ai],[2,2]);
  assert.equal(summary.limits.blocked,null);
  assert.ok(summary.sessions.every(row => !("rid" in row) && !("owner" in row)));
  assert.equal((await call("/api/session",{...opts,LIMIT_SCOPE:"global",body:talk()})).status,429);
  assert.equal((await start(null)).status,403);
});

test("D1 必須時の未設定・書き込み障害では OpenAI を呼ばない", async t => {
  silent(t);
  const {DB,sq} = database();
  sq.exec("CREATE TRIGGER deny BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT,'failed'); END;");
  let called = false;
  const OPENAI = {fetch() { called = true; throw new Error(); }};
  for (const settings of [{REQUIRE_D1:"true"},{DB}]) {
    for (const [path,body] of [["session",talk()],["diary",{transcript:[{who:"you",text:"作業"}]}],["history/ai",{kind:"manual",material:"記録"}]]) {
      assert.equal((await call("/api/"+path,{...settings,body,OPENAI})).status,503);
    }
  }
  assert.equal(called,false);
});

test("旧テーブルの記録を維持し、所有者不明の行は全体集計だけに含める", async () => {
  const {DB,sq} = database();
  sq.exec("ALTER TABLE sessions DROP COLUMN usage_modes; DROP INDEX sessions_active; DROP INDEX sessions_next_owner; ALTER TABLE sessions DROP COLUMN next_day; ALTER TABLE sessions DROP COLUMN day_seconds; DROP INDEX sessions_parent; DROP INDEX sessions_day_owner; ALTER TABLE sessions DROP COLUMN owner; ALTER TABLE sessions DROP COLUMN parent_rid");
  const day = (await call("/api/limits")).body.day;
  sq.prepare("INSERT INTO sessions(rid,day,created_at,last_seen,started,seconds) VALUES(?,?,1,1,1,90)").run(crypto.randomUUID(),day);
  assert.equal((await call("/api/limits",{DB})).body.usedSeconds,0);
  assert.equal((await call("/api/admin/summary",{DB})).body.limits.usedSeconds,90);
  assert.equal((await call("/api/session",{DB,body:talk()})).status,201);
});

test("上流の時間切れでは日記の予約を保持し、接続できなかった会話の枠は戻す", async t => {
  silent(t);
  const {DB} = database();
  const original = globalThis.setTimeout;
  t.mock.method(globalThis,"setTimeout",(fn,ms,...args)=>original(fn,[150000,20000].includes(ms)?5:ms,...args));
  const OPENAI = {fetch:()=>new Promise(()=>{})};
  for (const [path, body] of [
    ["/api/diary",{transcript:[{who:"you",time:"10:00",text:"設定"}]}],
    ["/api/session",talk()]
  ]) {
    const result = await call(path,{DB,OPENAI,body});
    assert.equal(result.status,504);
    assert.equal(result.body.code,"UPSTREAM_TIMEOUT");
  }
  const {body} = await call("/api/limits",{DB});
  assert.equal(body.usedAI,1);
  assert.equal(body.usedSessions,0);
});

test("年越しの通話は日ごとに分割し、再送・回数・時間制限・管理画面でも一致する",async t=>{
  let now=Date.parse("2026-12-31T23:59:30+09:00");
  t.mock.method(Date,"now",()=>now);
  const {DB,sq}=database();
  const settings={DB,DAILY_MAX_MINUTES:"1",TIMEZONE:"Asia/Tokyo"};
  const {rid}=(await call("/api/session",{...settings,body:talk()})).body;
  assert.equal((await call("/api/limits",settings)).body.resetInSeconds,30);
  now+=90000;
  const report=seconds=>call("/api/usage",{...settings,body:{rid,seconds,ended:true,replay:true}});
  for (const seconds of [90,90,45]) {
    const {body}=await report(seconds);
    assert.equal(body.limits.usedSeconds,60);
    assert.equal(body.limits.usedSessions,0);
    assert.equal(body.limits.remainingSeconds,0);
  }
  assert.equal((await call("/api/session",{...settings,body:talk()})).status,429);
  assert.equal((await call("/api/limits",{...settings,sub:"bob"})).body.usedSeconds,0);
  assert.equal((await call("/api/limits",{...settings,sub:"bob",LIMIT_SCOPE:"global"})).body.usedSeconds,60);
  assert.deepEqual((await call("/api/admin/summary",settings)).body.days,[
    {day:"2027-01-01",sessions:0,seconds:60,ai:0},
    {day:"2026-12-31",sessions:1,seconds:30,ai:0}
  ]);
  assert.equal(sq.prepare("SELECT seconds FROM sessions").get().seconds,90);
});

test("同じ利用者の同時接続だけを警告し、古い控えの再送で接続中に戻さない",async t=>{
  let now=Date.parse("2026-12-21T12:00:00+09:00");
  t.mock.method(Date,"now",()=>now);
  const {DB}=database();
  const start=async(sub,previous)=> (await call("/api/session",{DB,sub,body:talk(previous)})).body.rid;
  const update=async(rid,extra={})=>call("/api/usage",{DB,body:{rid,seconds:10,...extra}});
  const first=await start("u");
  await start("bob");
  assert.equal((await update(first)).body.concurrent,false);
  const next=await start("u",first);
  assert.equal((await update(next)).body.concurrent,false);
  const other=await start("u");
  assert.equal((await update(next)).body.concurrent,true);
  assert.equal((await update(other,{owner:"wrong"})).status,403);
  now+=91000;
  await update(other,{replay:true});
  assert.equal((await update(next)).body.concurrent,false);
});

test("料金は日付ごとの内訳だけを集計し、再送と全員共通枠でも他人の実績を混ぜない",async t=>{
  let now=Date.parse("2026-12-31T23:59:30+09:00");
  t.mock.method(Date,"now",()=>now);
  const {DB}=database();
  const opts={DB,LIMIT_SCOPE:"global",TIMEZONE:"Asia/Tokyo"};
  const {rid,daySeconds}=(await call("/api/session",{...opts,body:talk()})).body;
  assert.equal(daySeconds,30);
  now+=90000;
  const usage=(seconds,modes)=>call("/api/usage",{...opts,body:{rid,seconds,modes}});
  assert.equal((await usage(90,[30,0,0,0,60,-1])).status,400);
  assert.equal((await usage(90,[30,0,0,0,60,1])).status,400);
  for (let i=0;i<2;i++) assert.equal((await usage(90,[15,15,0,0,40,20])).status,200);
  await usage(10,[10,0,0,0,0,0]);
  const bob={...opts,sub:"bob"};
  const old=(await call("/api/session",{...bob,body:talk()})).body;
  await call("/api/usage",{...bob,body:{rid:old.rid,seconds:50}});
  assert.equal((await call("/api/costs?scope=global",bob)).status,403);
  const report=(await call("/api/costs",opts)).body;
  assert.equal(report.since,"2026-02-01");
  assert.deepEqual((await call("/api/costs?period=current",opts)).body.days,report.days.slice(0,1));
  assert.deepEqual(report.days,[
    {day:"2027-01-01",sessions:0,seconds:60,audio:0,video:40,standby:20},
    {day:"2026-12-31",sessions:1,seconds:30,audio:15,video:15,standby:0}
  ]);
  assert.deepEqual((await call("/api/costs",bob)).body.days,[{day:"2027-01-01",sessions:1,seconds:50,audio:0,video:0,standby:0}]);
  const all=(await call("/api/costs?scope=global",opts)).body;
  assert.equal(all.days[0].seconds,110);
  assert.equal(all.days[0].video,40);
});

test("開始前に D1 未設定と必須設定を区別できる",async()=>{
  for(const required of [true,false]){
    const {body}=await call("/api/config",{REQUIRE_D1:String(required)});
    assert.equal(body.db,false);
    assert.equal(body.d1Required,required);
    const summary=await call("/api/admin/summary",{REQUIRE_D1:String(required)});
    assert.equal(summary.status,required ? 503 : 200);
    if(required) assert.match(summary.body.error,/DB が未設定/);
  }
});

test("Access 鍵配信の障害を401と区別し、期限切れの鍵を使わず、同時取得をまとめる",async t=>{
  silent(t);
  assert.equal((await call("/api/config")).status,200);
  const now=Date.now();
  t.mock.method(Date,"now",()=>now+700000);
  const request=()=>worker.fetch(new Request("https://c.test/api/config",{
    headers:{"Cf-Access-Jwt-Assertion":token(A,"u")}
  }),env);
  const original=globalThis.fetch;
  let calls=0;
  try {
    globalThis.fetch=async()=>{ calls++; throw new Error("offline"); };
    const results=await Promise.all([request(),request(),request()]);
    assert.equal(calls,1);
    for(const res of results){
      assert.equal(res.status,503);
      assert.equal(res.headers.get("X-Access-Login"),null);
      assert.equal((await res.json()).code,"ACCESS_KEYS_UNAVAILABLE");
    }
    globalThis.fetch=async()=>Response.json({keys:[]});
    assert.equal((await request()).status,503);
  } finally {globalThis.fetch=original;}
  const before=fetched;
  assert.deepEqual((await Promise.all([request(),request()])).map(r=>r.status),[200,200]);
  assert.equal(fetched,before+1);
  assert.equal((await call("/api/config",{key:unknown})).status,401);
});
