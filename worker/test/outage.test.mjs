// 通信や Access のログインが切れたとき
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Window } from "happy-dom";
import { MB, openPage, sleep, until } from "./fake-browser.mjs";

const back = (p) => { p.st.offline = false; p.window.dispatchEvent(new p.window.Event("focus")); };
const alerting = (p) => !p.$("netAlert").classList.contains("hidden");
const total = (p) => p.st.parts.reduce((n, x) => n + x.size, 0);

describe("通信が切れたとき", { concurrency: true }, () => {
  it("R2 だけの録画は 5 秒切れても止めず、戻ったら全部送る", async () => {
    const p = await openPage({ rec: true });
    await p.start(); p.say("設定");
    const r = p.st.recorders[0];
    r.emit(9 * MB); await sleep(50);
    p.st.offline = true;
    r.emit(8 * MB); await sleep(5000);
    assert.equal(r.state, "recording");
    assert.ok(alerting(p));
    assert.match(p.$("netText").textContent, /録画はこの端末に残して/);
    back(p);
    r.emit(3 * MB);
    assert.ok(await until(() => !alerting(p), 1000));
    await p.finish();
    assert.ok(await until(() => p.st.completed.length === 1, 2000));
    assert.equal(total(p), 20 * MB);
    assert.deepEqual(p.st.parts.map((x) => x.part), [1, 2, 3]);
    assert.ok(await until(() => p.$("saveState").textContent === "保存完了", 1000), p.$("saveState").textContent);
    assert.equal(p.asksBeforeClose(), false);
  });
  it("切れたまま会話がおわっても、戻れば録画・字幕・文字起こしを送る", async () => {
    const p = await openPage({ rec: true });
    await p.start(); p.say("設定");
    p.st.offline = true;
    p.st.recorders[0].emit(MB);
    await p.finish();
    await sleep(1500);
    assert.equal(p.asksBeforeClose(), true);
    assert.equal(p.$("savedList").querySelectorAll("button").length, 0);
    back(p);
    assert.ok(await until(() => p.$("saveState").textContent === "保存完了", 3000), p.$("saveState").textContent);
    assert.equal(total(p), MB);
    const names = p.st.puts.map((x) => x.name.split("/")[1]);
    assert.ok(names.includes("recording-01.vtt") && names.includes("transcript.md"), names.join());
  });
  it("10 分待っても戻らなければ、動画全体をダウンロードで渡す", async () => {
    const p = await openPage({ rec: true });
    await p.start();
    p.st.recorders[0].emit(9 * MB); await sleep(50);
    p.st.offline = true;
    p.st.recorders[0].emit(MB);
    await p.finish();
    p.st.clockOffset = 11 * 60_000;
    const button = () => p.$("savedList").querySelector("button");
    assert.ok(await until(button, 6000));
    button().click();
    assert.equal(p.st.downloads.at(-1).size, 10 * MB);
  });
});

describe("失敗の説明", { concurrency: true }, () => {
  for (const [name, text] of [["NotAllowedError", /許可/], ["NotFoundError", /見つかりません/], ["NotReadableError", /ほかのアプリ/]]) {
    it(`マイクを使えない理由と直し方を伝える（${name}）`, async () => {
      const p = await openPage();
      p.st.micFails = name;
      p.$("start").click();
      assert.ok(await until(() => text.test(p.$("status").textContent), 1000), p.$("status").textContent);
      assert.equal(p.$("start").disabled, false);
    });
  }
  it("はじめるときにつながらなければログインの確認を案内し、つながると消す", async () => {
    const p = await openPage();
    p.st.offline = true;
    p.$("start").click();
    assert.ok(await until(() => /ログインが切れた可能性/.test(p.$("status").textContent), 1000));
    assert.ok(alerting(p));
    assert.equal(p.$("netAlert").querySelector("a").getAttribute("href"), "/signed-in");
    back(p);
    assert.ok(await until(() => !alerting(p), 1000));
  });
  it("日記も英語のエラーのままにしない", async () => {
    const p = await openPage();
    await p.start(); p.say("a");
    p.st.offline = true;
    p.$("makeDiary").click();
    assert.ok(await until(() => /日記を作れませんでした：サーバーにつながりません/.test(p.$("status").textContent), 1000));
    p.st.offline = false;
    await p.finish();
  });
});

describe("R2 の一時エラー", { concurrency: true }, () => {
  it("録画の開始と仕上げが一度失敗しても、送り直して保存する", async () => {
    const p = await openPage({ rec: true });
    p.st.createFailures = p.st.completeFailures = 1;
    await p.start();
    p.st.recorders[0].emit(MB);
    await p.finish();
    assert.ok(await until(() => p.$("saveState").textContent === "保存完了", 4000), p.$("saveState").textContent);
    assert.equal(p.st.completed.length, 1);
    assert.equal(total(p), MB);
  });
  it("6 秒ほど続いても録画を止めず、全部送る", async () => {
    const p = await openPage({ rec: true, patience: 120_000 });
    const t = Date.now();
    p.st.partFails = () => Date.now() - t < 6000;
    await p.start();
    const r = p.st.recorders[0];
    r.emit(9 * MB);
    await sleep(5500);
    assert.equal(r.state, "recording");
    await p.finish();
    assert.ok(await until(() => p.$("saveState").textContent === "保存完了", 5000), p.$("saveState").textContent);
    assert.equal(total(p), 9 * MB);
  });
  it("続いて録画が止まっても、次の会話ではまた自動で録画する", async () => {
    const p = await openPage({ rec: true });
    p.st.partFails = () => true;
    await p.start();
    p.st.recorders[0].emit(9 * MB);
    assert.ok(await until(() => p.st.recorders[0].state === "inactive", 6000));
    assert.equal(p.$("autoRec").checked, true);
    await p.finish();
    p.st.partFails = () => false;
    await p.start();
    assert.equal(p.st.recorders.length, 2);
    await p.finish();
  });
});

describe("ログイン切れの見分け", { concurrency: true }, () => {
  it("R2 を使わない会話でも、利用記録が届かなければ知らせる", async () => {
    const p = await openPage({ r2: false });
    await p.start();
    p.st.offline = true;
    p.st.clockOffset = 31_000;
    assert.ok(await until(() => alerting(p), 2500));
    p.st.offline = false;
    await p.finish();
  });
  it("OpenAI 側の認証エラーを、ログイン切れと間違えない", async () => {
    const p = await openPage();
    await p.start(); p.say("a");
    p.st.diaryStatus = 401;
    p.$("makeDiary").click();
    assert.ok(await until(() => /OpenAI の認証/.test(p.$("status").textContent), 1000));
    assert.equal(alerting(p), false);
    await p.finish();
  });
  it("管理画面でも、つながらない理由を日本語で伝える", async () => {
    const html = readFileSync(new URL("../../public/admin.html", import.meta.url), "utf8");
    const script = /<script[^>]*>([\s\S]*?)<\/script>/;
    const w = new Window({ url: "https://coach.test/admin.html" });
    w.document.write(html.replace(script, ""));
    new Function("document", "window", "fetch", html.match(script)[1])(w.document, w, async () => { throw new TypeError("Failed to fetch"); });
    const text = () => w.document.getElementById("msg").textContent;
    assert.ok(await until(() => /ログインし直して/.test(text()), 1000), text());
  });
});

describe("Access 再認証待ち",{concurrency:true},()=>{
  it("転送先に従わず、待機期限が過ぎたら録画と会話を終了する",async()=>{
    const p=await openPage({userId:"alice",r2:false});
    await p.start();
    p.say("待機前の発言");
    let redirect;
    p.st.respond=(url,init)=>{
      if(url.pathname==="/api/config") {
        redirect=init.redirect;
        return new Response(null,{status:302,headers:{Location:"https://login.test/"}});
      }
    };
    p.drop();
    assert.ok(await until(()=>!p.$("accessRecovery").hidden,3000));
    assert.equal(redirect,"manual");
    assert.ok(await until(()=>!p.$("start").disabled,1500));
    assert.ok(p.$("accessRecovery").hidden);
    assert.match(p.$("transcript").textContent,/待機前の発言/);
    assert.equal(p.st.sessions.length,1);
  });
  it("認証の確認中に終了した場合は遅れて成功しても再開しない",async()=>{
    const p=await openPage({userId:"alice",r2:false});
    await p.start();
    const hold=Promise.withResolvers();
    let checks=0;
    p.st.respond=(url)=>{
      if(url.pathname==="/api/config") return ++checks===1 ? Response.json({userId:"bob"}) : hold.promise;
    };
    p.drop();
    assert.ok(await until(()=>!p.$("accessRecovery").hidden,3000));
    p.$("resumeAccess").click();
    assert.ok(await until(()=>checks===2,250));
    p.$("stop").click();
    hold.resolve(Response.json({userId:"alice"}));
    await sleep(80);
    assert.ok(p.$("accessRecovery").hidden);
    assert.equal(p.st.connections.length,1);
    assert.equal(p.st.sessions.length,1);
  });
  it("保存時の HTML 応答は認証待ちにして、同じ接頭辞でも別利用者に送らない",async()=>{
    const p=await openPage({userId:"alice"});
    await p.start(); p.say("控え");
    let calls=0;
    p.st.respond=url=>{
      if(url.pathname==="/api/store/put") {
        calls++;
        return new Response("<html>login</html>",{headers:{"Content-Type":"text/html; charset=utf-8"}});
      }
      if(url.pathname==="/api/config") return Response.json({userId:"bob",storePrefix:p.st.prefix});
    };
    await p.finish();
    assert.ok(await until(()=>/元の利用者/.test(p.$("transferList").textContent),1000));
    back(p);
    assert.ok(await until(()=>p.$("transferBox").hidden,2000));
    assert.equal(calls,1);
    assert.match(p.$("saveState").textContent,/保存エラー/);
  });
});
