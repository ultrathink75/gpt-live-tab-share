// 返事が来ない・遅いときに、ほかの働きまで止めないこと
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MB, openPage, sleep, until } from "./fake-browser.mjs";

const never = () => new Promise(() => {});
const big = (p, size) => p.st.recorders.at(-1).ondataavailable({ data: { size: size * MB } });

describe("返事が来ないとき", { concurrency: true }, () => {
  it("今日の残りの返事が来なくても、共有と録画を始める", async () => {
    const p = await openPage({ rec: true });
    p.st.limitsHold = never();
    await p.start();
    assert.ok(await until(() => p.st.recorders.length === 1, 1000));
    assert.match(p.$("liveBadge").textContent, /送信中/);
    await p.finish();
  });
  it("あとから届いた今日の残りで、終了の時刻を決め直す", async () => {
    const p = await openPage();
    let release;
    p.st.limitsHold = new Promise((r) => { release = r; });
    p.st.limits = { enabled: true, usedSeconds: 3600, usedSessions: 1, maxMinutes: 60, maxSessions: 20, remainingSeconds: 0, blocked: null };
    await p.start();
    release();
    const closed = () => p.st.connections[0].channel.sent.some((e) => e.type === "session.close");
    assert.ok(await until(closed, 3000), "残りが 0 なら会話をおえる");
    await p.finish();
  });
  it("日記の返事が来なければ、時間切れを知らせて押し直せる", async () => {
    const p = await openPage();
    await p.start(); p.say("a");
    p.st.diaryHold = never();
    p.$("makeDiary").click();
    assert.ok(await until(() => !p.$("makeDiary").disabled, 2000));
    assert.match(p.$("status").textContent, /時間内に返事がありませんでした/);
    p.st.diaryHold = null;
    p.$("makeDiary").click();
    assert.ok(await until(() => p.$("diaryText").textContent === "日記", 1000));
    await p.finish();
  });
  it("つなぎ直しでは、前の接続の rid を伝える", async () => {
    const p = await openPage();
    await p.start();
    p.drop();
    assert.ok(await p.reconnected());
    assert.equal(p.st.sessions[0].previousRid, undefined);
    assert.equal(p.st.sessions[1].previousRid, "rid1");
    await p.finish();
    await p.start();
    assert.equal(p.st.sessions[2].previousRid, undefined, "新しい会話は続きとして扱わない");
    await p.finish();
  });
});

describe("録画の保持量が上限に達したとき", { concurrency: true }, () => {
  it("フォルダに残せていれば、R2 への送信だけをやめて録画を続ける", async () => {
    const p = await openPage({ folder: true, rec: true });
    p.st.createHold = never();   // R2 の返事が来ない
    await p.start();
    for (let i = 0; i < 5; i++) { big(p, 90); await sleep(10); }
    assert.equal(p.st.recorders[0].state, "inactive");
    assert.equal(p.st.recorders.at(-1).state, "recording");
    assert.match(p.$("warn").textContent, /R2 への保存をやめました/);
    assert.match(p.$("queueInfo").textContent, /R2送信待ち 180.0/);
    const written = Object.entries(p.st.files).filter(([name]) => name.endsWith(".webm")).flatMap(([,chunks])=>chunks);
    assert.equal(written.length, 5, "フォルダには全部書く");
    await p.finish();
    assert.ok(p.st.closedFiles.some((name) => name.endsWith(".webm")));
  });
  it("フォルダに書けていなければ、R2 の分を捨てずに録画を止める", async () => {
    const p = await openPage({ folder: true, rec: true });
    p.st.createHold = never();
    p.st.folderWriteFails = true;
    await p.start();
    for (let i = 0; i < 5; i++) { if (p.st.recorders.at(-1).state === "recording") big(p, 90); await sleep(10); }
    assert.equal(p.st.recorders[0].state, "inactive");
    assert.equal(p.st.recorders.at(-1).state,"inactive");
    assert.match(p.$("queueInfo").textContent, /R2送信待ち 450.0/);
  });
});
