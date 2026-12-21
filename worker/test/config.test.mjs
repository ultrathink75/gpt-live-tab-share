import assert from "node:assert/strict";
import { test } from "node:test";
import { accessEnv, accessHeaders } from "./access-fixture.mjs";
import worker, { storeKey } from "../src/index.ts";
import { DEFAULT_BACKEND_MODEL, MODEL, buildCreateRequest, buildDiaryRequest } from "../../shared/session-config.mjs";

const transcript = [{ who: "you", text: "確認" }];

function request(path, body, env = {}, claims = {}) {
  return worker.fetch(new Request("https://coach.test/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { Origin: "https://coach.test", ...accessHeaders(claims), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), { ...accessEnv, ...env });
}

test("OpenAI 未設定時は3つのAPIが同じ設定エラーを返す", async () => {
  for (const [path, body] of [["check"], ["session", { sdp: "m=video" }], ["diary", { transcript }]]) {
    const response = await request(path, body);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "OPENAI_NOT_CONFIGURED");
  }
});

test("無効な検索先はOpenAIに渡さず、全体検索に広げない", async () => {
  let called = false;
  const env = { OPENAI: { fetch: () => { called = true; } } };
  for (const searchDomains of ["", "bad", "docs.example.com, bad", Array(21).fill("example.com")]) {
    const res = await request("session", { sdp: "m=video", searchPreset: "custom", searchDomains }, env);
    assert.equal(res.status, 400);
  }
  assert.equal((await request("session", { sdp: "m=video", searchPreset: "unknown" }, env)).status, 400);
  assert.equal(called, false);
});

test("ドメインの正規化と重複除去を維持する", () => {
  const built = buildCreateRequest({ sdp: "m=video", searchPreset: "custom", searchDomains: "https://Docs.Example.com/a, *.docs.example.com" });
  assert.deepEqual(built.payload.session.delegation.responses.tools[0].filters.allowed_domains, ["docs.example.com"]);
});

test("接続確認と実リクエストで同じモデルを使う", async () => {
  const session = buildCreateRequest({ sdp: "m=video" }).payload.session;
  assert.equal(session.model, MODEL);
  assert.equal(session.delegation.responses.model, DEFAULT_BACKEND_MODEL);
  assert.equal(buildDiaryRequest({ transcript }).payload.model, DEFAULT_BACKEND_MODEL);
  const sent = [];
  const env = {
    LIVE_MODEL: "live", BACKEND_MODEL: "backend", DIARY_MODEL: "diary",
    OPENAI: { async fetch(url, init) {
      if (url.endsWith("/models")) return Response.json({ data: ["live", "backend", "diary"].map(id => ({ id })) });
      sent.push(JSON.parse(init.body));
      if (url.endsWith("/sessions")) return Response.json({ transport: { sdp: "answer" } });
      return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
    } },
  };
  const check = await (await request("check", undefined, env)).json();
  assert.ok(check.liveModelListed && check.backendModelListed && check.diaryModelListed);
  assert.equal((await request("session", { sdp: "m=video" }, env)).status, 201);
  assert.equal((await request("diary", { transcript }, env)).status, 200);
  assert.equal(sent[0].session.model, check.liveModel);
  assert.equal(sent[0].session.delegation.responses.model, check.backendModel);
  assert.equal(sent[1].model, check.diaryModel);
});

test("新旧の会話フォルダをR2で使用できる", () => {
  for (const folder of ["20261220-083400", "20261220-083400-" + crypto.randomUUID()]) {
    assert.equal(storeKey({}, folder + "/recording-01.webm"), "live-tab-share/" + folder + "/recording-01.webm");
  }
});

test("画面・設定・管理・保存を含む全経路で Access 認証を必須にする", async () => {
  for (const path of ["/", "/admin.html", "/api/config", "/api/check", "/api/admin/summary", "/api/limits", "/api/store/put", "/api/session", "/api/diary", "/api/usage"]) {
    const req = new Request("https://coach.test" + path);
    assert.equal((await worker.fetch(req, {})).status, 503, path);
    assert.equal((await worker.fetch(req, accessEnv)).status, 401, path);
  }
});

test("発行元・対象・期限・署名が不正な JWT を拒否する", async () => {
  const invalid = accessHeaders();
  invalid["Cf-Access-Jwt-Assertion"] += "xx";
  for (const headers of [invalid, accessHeaders({ aud: ["other"] }), accessHeaders({ iss: "https://other.test" }), accessHeaders({ exp: 0 })]) {
    const req = new Request("https://coach.test/api/config", { headers });
    assert.equal((await worker.fetch(req, accessEnv)).status, 401);
  }
});

test("認証した利用者には画面と設定を返し、別オリジンからの書き込みを断る", async () => {
  const headers = accessHeaders();
  const env = { ...accessEnv, ASSETS: { fetch: () => new Response("screen") } };
  const page = await worker.fetch(new Request("https://coach.test/", { headers }), env);
  assert.equal(await page.text(), "screen");
  assert.equal((await request("config")).status, 200);
  const cross = new Request("https://coach.test/api/session", { method: "POST", headers: { ...headers, Origin: "https://other.test" } });
  assert.equal((await worker.fetch(cross, env)).status, 403);
});

test("アプリと OS に合わせて案内し、公式ヘルプの検索範囲を限定する", () => {
  for (const [os,site,searchPreset,domains] of [
    ["Windows","Excel","microsoft",["support.microsoft.com","learn.microsoft.com"]],
    ["macOS","Finder","apple",["support.apple.com"]],
  ]) {
    const {session} = buildCreateRequest({sdp:"m=video",os,site,searchPreset}).payload;
    assert.ok(session.instructions.includes("「" + site + "」"));
    assert.ok(session.instructions.includes("操作環境は " + os));
    assert.ok(session.delegation.responses.instructions.includes(os));
    assert.deepEqual(session.delegation.responses.tools[0].filters.allowed_domains,domains);
    assert.ok(buildDiaryRequest({transcript,os,site}).payload.input.includes("OS：" + os));
  }
  const {session} = buildCreateRequest({sdp:"m=video",os:"unexpected-os"}).payload;
  assert.doesNotMatch(JSON.stringify(session),/unexpected-os/);
});

test("引き継ぎは本人の1500文字以内の資料に限定し、指示と分離する",async()=>{
  const env={OPENAI:{fetch:()=>assert.fail("送信不可")}};
  const claims={sub:"alice"};
  const owner=(await (await request("config",undefined,env,claims)).json()).userId;
  assert.ok(owner);
  const sdp="m=video";
  assert.equal((await request("session",{sdp,handoff:{owner:"other",text:"資料"}},env,claims)).status,403);
  assert.equal((await request("session",{sdp,handoff:{owner,text:"あ".repeat(1501)}},env,claims)).status,400);
  const {session}=buildCreateRequest({sdp,handoff:{owner,text:"前回のメモ"}}).payload;
  assert.equal(session.input[1].role,"user");
  assert.match(session.input[1].content[0].text,/前回のメモ/);
  assert.doesNotMatch(session.instructions,/前回のメモ/);
});

test("D1 がなくても再接続の利用者が異なる場合は会話の履歴を上流へ送信しない",async()=>{
  let sent=false;
  const env={OPENAI:{fetch(){sent=true;throw new Error("unexpected");}}};
  const res=await request("session",{sdp:"m=video",owner:"someone-else",history:transcript},env);
  assert.equal(res.status,403);
  assert.equal((await res.json()).code,"OWNER_CHANGED");
  assert.equal(sent,false);
});
