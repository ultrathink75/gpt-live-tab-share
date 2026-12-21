// つけっぱなし、ページを閉じるとき、マイクが外れたとき、画面のヘッダー
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { openPage, sleep, until } from "./fake-browser.mjs";
import { accessEnv, accessHeaders } from "./access-fixture.mjs";
import worker from "../src/index.ts";

const MIN = 60_000;
const sent = (p, type) => p.st.connections.at(-1).channel.sent.filter((e) => e.type === type);
const closing = (p) => sent(p, "session.close").length > 0;
async function idlePage(minutes = "10") {
  const p = await openPage();
  for (const id of ["timer", "warnAt"]) p.$(id).value = "0";
  p.$("idleEnd").value = minutes;
  await p.start();
  return p;
}
const warned = (p) => until(() => /あと 1 分で会話をおえます/.test(p.$("warn").textContent), 2500);

describe("使っていない会話", { concurrency: true }, () => {
  it("1 分前に声と画面で知らせ、そのままなら会話をおえる", async () => {
    const p = await idlePage();
    p.st.clockOffset = 8 * MIN;
    await sleep(1200);
    assert.equal(p.$("warn").textContent, "");
    p.st.clockOffset = 9.1 * MIN;
    assert.ok(await warned(p));
    assert.ok(sent(p, "session.instructions.append").some((e) => /まもなく会話をおえます/.test(e.content)));
    assert.equal(closing(p), false);
    p.st.clockOffset = 10.2 * MIN;
    assert.ok(await until(() => closing(p), 2500));
    await p.finish();
  });
  it("知らせのあとに話しかけるかクリックすると続け、コーチの声だけでは続けない", async () => {
    const talk = await idlePage(), click = await idlePage(), coach = await idlePage();
    for (const p of [talk, click, coach]) p.st.clockOffset = 9.1 * MIN;
    assert.ok((await Promise.all([talk, click, coach].map(warned))).every(Boolean));
    talk.say("続けます");
    click.$("transcript").click();
    coach.coachSays("まもなくおえます");
    for (const p of [talk, click, coach]) p.st.clockOffset = 10.3 * MIN;
    assert.ok(await until(() => closing(coach), 2500));
    assert.deepEqual([closing(talk), closing(click)], [false, false]);
    assert.equal(talk.$("warn").classList.contains("show"), false);
    for (const p of [talk, click, coach]) await p.finish();
  });
  it("時計が大きく飛んでも、知らせる前にはおえない。「おわらない」なら知らせもしない", async () => {
    const p = await idlePage(), off = await idlePage("0");
    p.st.clockOffset = off.st.clockOffset = 180 * MIN;
    assert.ok(await warned(p));
    await sleep(1200);
    assert.deepEqual([closing(p), closing(off), off.$("warn").textContent], [false, false, ""]);
    for (const x of [p, off]) await x.finish();
  });
});

describe("会話の途中", { concurrency: true }, () => {
  it("ページを閉じるとき、会話の終わりを伝える", async () => {
    const p = await openPage();
    await p.start();
    p.window.dispatchEvent(new p.window.Event("pagehide"));
    assert.ok(closing(p));
    await p.finish();
  });
  it("マイクが外れたら知らせ、つなぎ直すと新しいマイクの音を送る", async () => {
    const p = await openPage();
    await p.start();
    const button = p.$("fixMic"), hidden = () => button.classList.contains("hidden");
    assert.equal(hidden(), true);
    p.st.mics[0].stop();
    p.st.mics[0].dispatchEvent(new Event("ended"));
    assert.equal(hidden(), false);
    assert.match(p.$("warn").textContent, /マイクが外れました/);
    assert.ok(await until(() => p.$("stateChip").textContent === "マイクが外れています", 1000));
    p.st.micFails = true;
    await button.onclick();
    assert.match(p.$("warn").textContent, /使えませんでした/);
    assert.deepEqual([hidden(), button.disabled], [false, false], "もう一度試せる");
    p.st.micFails = false;
    await button.onclick();
    assert.equal(hidden(), true);
    assert.equal(p.st.connections[0].micTrack, p.st.mics[1]);
    await p.finish();
    assert.equal(p.st.mics[1].readyState, "ended", "会話がおわったらマイクを放す");
  });
});

it("画面に埋め込みと外部スクリプトを断るヘッダーを付け、自分のスクリプトは許可する", async () => {
  const types = { html: "text/html; charset=utf-8", js: "text/javascript", mjs: "text/javascript" };
  let asked;
  const ASSETS = { fetch: async (request) => {
    asked = request;
    const name = new URL(request.url).pathname.slice(1) || "index.html";
    return new Response(readFileSync(new URL("../../public/" + name, import.meta.url)), { headers: { "Content-Type": types[name.split(".").pop()], ETag: '"old"' } });
  } };
  const modules = readdirSync(new URL("../../public/", import.meta.url)).filter(name => name.endsWith(".mjs"));
  for (const name of ["", ...modules, "admin.html", "history.html", "history.js"]) {
    const res = await worker.fetch(new Request("https://coach.test/" + name, { headers: { ...accessHeaders({ sub:"admin" }), "If-None-Match": '"old"' } }), { ...accessEnv, ASSETS, ADMIN_USER_IDS:createHash("sha256").update(JSON.stringify(["team.test","admin"])).digest("hex") });
    const policy = res.headers.get("Content-Security-Policy");
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy.match(/script-src[^;]*/)[0], /unsafe/);
    assert.equal(res.headers.get("X-Frame-Options"), "DENY");
    assert.equal(asked.headers.get("If-None-Match"), null);
    const text = await res.text();
    assert.equal(text, readFileSync(new URL("../../public/" + (name || "index.html"), import.meta.url), "utf8"));
    if (name.endsWith(".js") || name.endsWith(".mjs")) {
      assert.match(res.headers.get("Content-Type"), /^text\/javascript/);
      continue;
    }
    for (const [, code] of text.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)) {
      assert.ok(policy.includes(`'sha256-${createHash("sha256").update(code).digest("base64")}'`), name);
    }
  }
});

describe("通話の開始通知と切断の競合", () => {
  it("同じ接続の開始通知が重複しても会話と録画を初期化しない", async () => {
    const p = await openPage({rec:true});
    await p.start();
    try {
      p.say("開始後の発言");
      const before = p.$("transcript").textContent;
      const channel = p.st.connections.at(-1).channel;
      channel.dispatchEvent(new MessageEvent("message",{data:JSON.stringify({type:"session.started"})}));
      await sleep(30);
      assert.match(before,/開始後の発言/);
      assert.equal(p.$("transcript").textContent,before);
      assert.equal(p.st.recorders.length,1);
    } finally { await p.finish(); }
  });
  for (const failure of ["closed","throw"]) {
    it("終了通知を送れない場合もマイクと画面を解放する "+failure,async()=>{
      const p = await openPage({rec:true});
      await p.start();
      const channel = p.st.connections.at(-1).channel;
      if (failure==="closed") channel.readyState = "closing";
      else channel.send = () => { throw new Error("closed"); };
      p.$("stop").click();
      assert.ok(await until(()=>!p.$("start").disabled,500));
      assert.equal(p.st.mics[0].readyState,"ended");
      assert.equal(p.st.screenTracks[0].readyState,"ended");
      assert.equal(channel.readyState,"closed");
      assert.match(p.$("status").textContent,/終了通知/);
    });
  }
});
