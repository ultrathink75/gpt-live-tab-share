// 画面（public/index.html）の動きの試験。場面ごとに別のページを開くので、並べて動かせる
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MB, openPage, sleep, until } from "./fake-browser.mjs";

const folderOf = (file) => file.name.split("/")[0];

describe("画面", { concurrency: true }, () => {
  describe("記録", { concurrency: true }, () => {
    it("2 回目の会話の記録・日記・履歴に、前の会話が混ざらない", async () => {
      const p = await openPage();
      await p.start();
      p.say("ICHI");
      await p.finish();
      const first = p.st.puts.find((f) => f.body.includes("ICHI"));
      assert.ok(first, "1 回目の文字起こしが自動で保存される");

      p.st.clockOffset = 5000;
      await p.start();
      p.say("NI");
      const second = await p.saveText();
      assert.match(second.body, /NI/);
      assert.doesNotMatch(second.body, /ICHI/);
      assert.notEqual(folderOf(second), folderOf(first));

      // 日記を書いているあいだに、3 回目を始める
      let release;
      p.st.diaryHold = new Promise((r) => { release = r; });
      p.$("makeDiary").click();
      await sleep(30);
      assert.doesNotMatch(JSON.stringify(p.st.diaries[0]), /ICHI/);
      await p.finish();
      p.st.clockOffset = 10_000;
      await p.start();
      release();
      assert.ok(await until(() => p.st.puts.some((f) => f.name.endsWith("/diary.md")), 2000));
      assert.equal(folderOf(p.st.puts.find((f) => f.name.endsWith("/diary.md"))), folderOf(second), "日記は元の会話のフォルダに入る");

      p.say("SAN");
      p.drop();
      assert.ok(await p.reconnected());
      assert.deepEqual(p.st.sessions.at(-1).history.map((h) => h.text), ["SAN"]);
      assert.match((await p.saveText()).body, /SAN/, "つなぎ直しても、同じ会話の記録が続く");
    });
  });

  describe("つなぎ直し", { concurrency: true }, () => {
    it("失敗しても、画面共有を保ったまま再試行する", async () => {
      const p = await openPage();
      await p.start();
      p.drop();
      p.st.sessionMode = "net";
      await until(() => p.st.sessions.length >= 2);
      p.st.sessionMode = "ok";
      assert.ok(await p.reconnected());
      assert.equal(p.st.screenTracks.length, 1);
      assert.equal(p.st.screenTracks[0].readyState, "live");
    });

    it("切断を繰り返したら 3 回で止まる", async () => {
      const p = await openPage();
      await p.start();
      for (let i = 0; i < 3; i++) { p.drop(); assert.ok(await p.reconnected()); }
      p.drop();
      assert.equal(await p.reconnected(), false);
      assert.equal(p.$("start").disabled, false);
    });

    it("1 分つながり続けたら、回数を数え直す", async () => {
      const p = await openPage();
      await p.start();
      for (let i = 0; i < 2; i++) { p.drop(); assert.ok(await p.reconnected()); }
      p.st.clockOffset = 61_000;
      await sleep(1100);
      for (let i = 0; i < 3; i++) { p.drop(); assert.ok(await p.reconnected()); }
    });

    it("利用上限（429）では繰り返さない", async () => {
      const p = await openPage();
      await p.start();
      p.drop();
      p.st.sessionMode = "429";
      await until(() => p.st.sessions.length >= 2);
      await sleep(4000);
      assert.equal(p.st.sessions.length, 2);
    });

    it("途中で「おわる」を押すとやめる", async () => {
      const p = await openPage();
      await p.start();
      p.drop();
      p.$("stop").click();
      await sleep(2500);
      assert.equal(p.st.sessions.length, 1);
      assert.equal(p.$("start").disabled, false);
      assert.equal(p.st.screenTracks[0].readyState, "ended");
    });

    it("終了タイマーは続きから数える", async () => {
      const p = await openPage();
      p.$("timer").value = "5";
      await p.start();
      p.st.clockOffset = 4 * 60_000;
      p.drop();
      assert.ok(await p.reconnected());
      await sleep(1100);
      assert.match(p.$("timerChip").textContent, / [01]:\d\d/);
    });

    it("時間切れでも再試行する", async () => {
      const p = await openPage();
      await p.start();
      p.st.sessionMode = "hang";
      p.drop();
      await until(() => p.st.sessions.length >= 2);
      await sleep(600);
      p.st.sessionMode = "ok";
      assert.ok(await p.reconnected());
      assert.equal(p.st.screenTracks[0].readyState, "live");
    });
  });

  describe("接続待ち", { concurrency: true }, () => {
    it("session.started が来なければ打ち切り、もう一度始められる", async () => {
      const p = await openPage();
      await p.connect();
      await sleep(700);
      assert.match(p.$("status").textContent, /時間内につながりませんでした/);
      assert.equal(p.$("start").disabled, false);
      assert.equal(p.st.screenTracks[0].readyState, "ended");
      await p.start();
      await sleep(600);
      assert.match(p.$("status").textContent, /つながりました/, "つながった後は時間切れにならない");
    });

    it("接続中に「おわる」でやめられる", async () => {
      const p = await openPage();
      p.st.sessionMode = "hang";
      p.$("start").click();
      await until(() => p.st.sessions.length);
      assert.equal(p.$("stop").disabled, false);
      p.$("stop").click();
      await sleep(50);
      assert.equal(p.$("start").disabled, false);
      assert.equal(p.$("stop").disabled, true);
      assert.equal(p.st.screenTracks[0].readyState, "ended");
    });
  });

  describe("録画", { concurrency: true }, () => {
    it("フォルダと R2 の両方に残る", async () => {
      const p = await openPage({ folder: true, rec: true });
      await p.start();
      p.st.recorders[0].emit(MB);
      await p.finish();
      assert.ok(await until(() => p.st.completed.length && !p.asksBeforeClose(), 2000));
      assert.ok(Object.keys(p.st.files).some((f) => f.endsWith("/recording-01.webm")));
    });

    it("フォルダに書けなくなっても、R2 には全部残る", async () => {
      const p = await openPage({ folder: true, rec: true });
      await p.start();
      p.st.folderWriteFails = true;
      p.st.recorders[0].emit(9 * MB);
      await sleep(80);
      p.st.recorders[0].emit(MB);
      await p.finish();
      assert.ok(await until(() => p.st.completed.length, 3000));
      assert.equal(p.st.parts.reduce((sum, x) => sum + x.size, 0), 10 * MB);
    });

    it("送信中に次の会話を始めても、元のフォルダに残る", async () => {
      const p = await openPage({ rec: true });
      await p.start();
      p.say("KOE");
      const folder = folderOf(await p.saveText());
      let release;
      p.st.partHold = new Promise((r) => { release = r; });
      p.st.recorders[0].emit(9 * MB);
      await sleep(30);
      await p.finish();
      assert.equal(p.asksBeforeClose(), true, "仕上げ中は閉じる前に確認する");

      p.st.clockOffset = 7000;
      p.$("autoRec").checked = false;
      await p.start();
      release();
      assert.ok(await until(() => p.st.completed.length && !p.asksBeforeClose(), 3000));
      const vtt = p.st.puts.filter((f) => f.name.endsWith(".vtt"));
      assert.equal(vtt.length, 1);
      assert.match(vtt[0].body, /KOE/);
      for (const f of [...p.st.parts, ...p.st.completed, ...vtt]) assert.equal(folderOf(f), folder);
    });

    it("R2 が途中で失敗したら、送れた分を残し、録画を止めて知らせる", async () => {
      const p = await openPage({ rec: true });
      await p.start();
      assert.equal(p.asksBeforeClose(), true, "録画中は閉じる前に確認する");
      p.st.partFails = (part) => part >= 2;
      p.st.recorders[0].emit(17 * MB);
      assert.ok(await until(() => p.st.completed.length, 8000));
      assert.equal(p.st.completed[0].parts, 1);
      assert.equal(p.st.aborted, 0);
      assert.equal(p.$("rec").textContent, "録画");
      assert.match(p.$("warn").textContent, /録画を止めました/);
    });

    it("R2 の一時的な失敗は、送り直して続ける", async () => {
      const p = await openPage({ rec: true });
      await p.start();
      let calls = 0;
      p.st.partFails = () => calls++ < 2;
      p.st.recorders[0].emit(9 * MB);
      assert.ok(await until(() => p.st.parts.length, 6000));
      await p.finish();
      assert.ok(await until(() => p.st.completed.length, 3000));
      assert.equal(p.st.completed[0].parts, 2);
    });

    it("異常停止したら次のファイルで続け、すぐ止まるなら繰り返さない", async () => {
      const p = await openPage({ rec: true });
      await p.start();
      p.st.recorders[0].emit(MB);
      p.st.clockOffset = 6000;
      p.st.recorders[0].crash();
      assert.ok(await until(() => p.st.recorders[1]?.state === "recording", 2000));
      p.st.recorders[1].crash();
      await sleep(100);
      assert.equal(p.st.recorders.length, 2);
      assert.equal(p.$("rec").textContent, "録画");
    });

    it("R2 の送信や開始が固まっても、フォルダへの録画は続いて仕上がる", async () => {
      for (const hold of ["partHold", "createHold"]) {
        const p = await openPage({ folder: true, rec: true });
        p.st[hold] = new Promise(() => {});
        await p.start();
        const r = p.st.recorders[0];
        assert.ok(r, "R2 の返事を待たずに録画を始める");
        r.emit(9 * MB);
        for (let i = 0; i < 5; i++) r.emit(MB);
        await p.finish();
        const file = Object.keys(p.st.files).find((f) => f.endsWith("/recording-01.webm"));
        assert.equal(p.st.files[file].length, 6);
        assert.ok(p.st.closedFiles.includes(file), "R2 を待たずに仕上げる");
        assert.ok(p.asksBeforeClose(), "R2 の分はまだ仕上げ中");
        assert.ok(await until(() => !p.asksBeforeClose(), 8000), "時間切れで、いつまでも待たない");
      }
    });

    it("R2 の録画を始められず、ほかに保存先がなければ、ダウンロードで渡す", async () => {
      const p = await openPage({ rec: true });
      p.st.createFails = true;
      let release;
      p.st.createHold = new Promise((r) => { release = r; });
      await p.start();
      p.st.recorders[0].emit(MB);
      release();
      await sleep(50);
      p.st.recorders[0].emit(MB);
      await p.finish();
      assert.ok(await until(() => p.$("savedList").querySelector("button"), 5000));
      p.$("savedList").querySelector("button").click();
      assert.equal(p.st.downloads.at(-1).size, 2 * MB, "始めのかけらも失わない");
    });

    it("約 10 分ごとに次のファイルに移り、前のファイルを仕上げる", async () => {
      const p = await openPage({ folder: true, rec: true });
      await p.start();
      p.st.recorders[0].emit(MB);
      assert.equal(p.st.recorders.length, 1);
      p.st.clockOffset = 10 * 60_000 + 1000;
      p.st.recorders[0].emit(MB);
      assert.ok(await until(() => p.st.closedFiles.some((f) => f.endsWith("/recording-01.webm")) && p.st.completed.length === 1, 2000));
      assert.equal(p.st.recorders.length, 2);
      assert.equal(p.st.recorders[1].state, "recording");
      assert.equal(p.$("rec").textContent, "録画を止める");
      p.st.recorders[1].emit(MB);
      await p.finish();
      assert.ok(await until(() => p.st.completed.length === 2 && !p.asksBeforeClose(), 2000));
      assert.ok(p.st.closedFiles.some((f) => f.endsWith("/recording-02.webm")));
    });

    it("メモリにためる録画は区切らない", async () => {
      const p = await openPage({ r2: false, rec: true });
      await p.start();
      p.st.clockOffset = 11 * 60_000;
      p.st.recorders[0].emit(MB);
      await sleep(50);
      assert.equal(p.st.recorders.length, 1);
      await p.finish();
    });

    it("未ダウンロードの録画があるあいだだけ、閉じる前に確認する", async () => {
      const p = await openPage({ r2: false, rec: true });
      await p.start();
      p.st.recorders[0].emit(MB);
      await p.finish();
      assert.equal(p.asksBeforeClose(), true);
      p.$("savedList").querySelector("button").click();
      assert.equal(p.asksBeforeClose(), false);
    });
  });
});
