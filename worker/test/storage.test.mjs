import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openPage, until } from "./fake-browser.mjs";

describe("会話ごとの保存", { concurrency: true }, () => {
  it("同一時刻でも別のキーになり、前回の日記を消す", async () => {
    const p = await openPage();
    p.st.fixedTime = Date.now();
    await p.start();
    p.say("first");
    const first = await p.saveText();
    p.$("makeDiary").click();
    assert.ok(await until(() => p.$("diaryText").textContent === "日記", 1000));
    await p.finish();
    await p.start();
    assert.equal(p.$("diaryText").textContent, "");
    assert.ok(p.$("diaryBox").classList.contains("hidden"));
    p.say("second");
    const second = await p.saveText();
    assert.notEqual(first.name, second.name);
    assert.match(second.name, /^\d{8}-\d{6}-[\da-f-]{36}\/transcript\.md$/);
    await p.finish();
  });

  it("遅れた日記を元の設定で保存し、次の画面に表示しない", async () => {
    const p = await openPage({ folder: true });
    await p.start();
    p.say("old");
    await p.finish();
    const folder = p.st.puts[0].name.split("/")[0];
    let release;
    p.st.diaryHold = new Promise(resolve => { release = resolve; });
    p.$("makeDiary").click();
    p.$("saveR2").checked = false;
    p.$("saveLocal").checked = false;
    await p.start();
    release();
    const name = folder + "/diary.md";
    assert.ok(await until(() => p.st.puts.some(f => f.name === name) && p.st.files[name], 1000));
    assert.equal(p.$("diaryText").textContent, "");
    assert.ok(p.$("makeDiary").disabled);
    await p.finish();
  });

  it("30秒後のローカル保存後、追加発言なしでも60秒後にR2へ保存する", async () => {
    const p = await openPage({ folder: true });
    await p.start();
    p.say("before");
    assert.ok(await until(() => p.st.puts.length === 1, 2500));
    const name = p.st.puts[0].name;
    p.st.clockOffset = 31000;
    p.say("after");
    assert.ok(await until(() => p.st.files[name]?.at(-1).includes("after"), 2500));
    assert.equal(p.st.puts.length, 1);
    p.st.clockOffset = 61000;
    assert.ok(await until(() => p.st.puts.at(-1).body.includes("after"), 2500));
    await p.finish();
  });

  it("R2の一時障害を再試行し、成功したローカルは書き直さない", async () => {
    const p = await openPage({ folder: true });
    await p.start();
    p.say("retry");
    p.st.putFailures = 1;
    await p.finish();
    assert.ok(await until(() => p.st.puts.length === 1, 2000));
    assert.equal(p.st.putAttempts, 2);
    assert.equal(p.st.files[p.st.puts[0].name].length, 1);
  });

  it("書き込み中に発言して終了しても古い記録が最後にならない", async () => {
    const p = await openPage();
    let release;
    p.st.putHold = new Promise(resolve => { release = resolve; });
    await p.start();
    p.say("first");
    await p.saveText();
    p.say("last");
    await p.finish();
    assert.equal(p.st.putAttempts, 1);
    release();
    assert.ok(await until(() => p.st.puts.length === 2, 1000));
    assert.match(p.st.puts.at(-1).body, /last/);
  });

  it("独自ドメインの空欄は画面共有より前に知らせる", async () => {
    const p = await openPage();
    p.$("searchPreset").value = "custom";
    p.$("start").click();
    assert.match(p.$("status").textContent, /ドメイン/);
    assert.equal(p.st.screenTracks.length, 0);
  });
});

describe("保存先がないときの文字起こし", { concurrency: true }, () => {
  it("はじめる前と開始時に知らせ、次の会話のあとでも受け取れる", async () => {
    const p = await openPage({ r2: false });
    p.$("saveLocal").checked = true;   // 既定の設定（フォルダは未選択）
    p.$("saveLocal").dispatchEvent(new p.window.Event("change"));
    assert.match(p.$("saveHint").textContent, /保存先が選ばれていません/);
    await p.start();
    assert.match(p.$("warn").textContent, /保存先が選ばれていません/);
    p.say("first");
    assert.ok(p.asksBeforeClose());
    await p.finish();
    const button = p.$("savedList").querySelector("button");
    assert.ok(button, "ダウンロードのボタンが出る");
    await p.start();
    assert.ok(p.asksBeforeClose(), "次の会話を始めても、前の分を忘れない");
    button.click();
    assert.match(await p.st.downloads.at(-1).text(), /first/);
    assert.equal(p.asksBeforeClose(), false);
    await p.finish();
  });

  it("保存できたら確認しない。保存に失敗したままなら確認する", async () => {
    const good = await openPage();
    good.$("saveR2").dispatchEvent(new good.window.Event("change"));
    await good.start();
    good.say("ok");
    await good.finish();
    assert.ok(await until(() => !good.asksBeforeClose(), 1000));
    assert.equal(good.$("saveHint").textContent, "");

    const bad = await openPage();
    bad.st.putFailures = Infinity;
    await bad.start();
    bad.say("ng");
    await bad.finish();
    assert.ok(await until(() => bad.$("savedList").querySelector("button"), 5000));
    assert.ok(bad.asksBeforeClose());
  });

  it("途中で切れた日記は、画面とファイルに途中までと書く", async () => {
    const p = await openPage();
    p.st.diaryReply = { diary: "# 書きかけ", incomplete: true };
    await p.start();
    p.say("a");
    p.$("makeDiary").click();
    assert.ok(await until(() => p.st.puts.some((f) => f.name.endsWith("/diary.md")), 1000));
    assert.match(p.st.puts.find((f) => f.name.endsWith("/diary.md")).body, /途中で切れています/);
    assert.match(p.$("diaryText").textContent, /途中で切れています/);
    assert.match(p.$("savedList").textContent, /途中まで/);
    await p.finish();
  });
});
