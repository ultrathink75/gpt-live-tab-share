import { test } from "node:test";
import assert from "node:assert/strict";
import { openPage, until } from "./fake-browser.mjs";
import { createSessionAudio } from "../../public/session-audio.mjs";

for (const status of [503, 429, 408]) {
  test(`通信復旧時に確認APIが${status}を返しても保存先を再照合し、別の利用者には送らない`, async () => {
    const page = await openPage({ patience: 10_000 });
    await page.start();
    page.say("記録");
    page.st.offline = true;
    await page.finish();
    const retry = () => [...page.$("transferList").querySelectorAll("button")]
      .find(button => !button.hidden && button.textContent === "今すぐ再試行");
    assert.ok(await until(retry, 1000));
    let checks = 0;
    page.st.offline = false;
    page.st.prefix = "other/";
    page.st.respond = url => {
      if (url.pathname === "/api/config" && ++checks === 1) return Response.json(null, { status });
    };
    retry().click();
    assert.ok(await until(() => checks === 1 && retry(), 1000));
    retry().click();
    assert.ok(await until(() => page.$("transferBox").hidden, 1000));
    assert.equal(checks, 2);
    assert.equal(page.st.putAttempts, 0);
    assert.ok(page.asksBeforeClose());
    assert.match(page.$("savedList").textContent, /ダウンロード/);
  });
}

test("接続の中止で会話作成リクエストも中止し、次の会話を開始できる", async () => {
  const page = await openPage();
  let signal;
  page.st.respond = (url, init) => {
    if (url.pathname !== "/api/session") return;
    signal = init.signal;
    return new Promise(() => {});
  };
  page.$("start").click();
  assert.ok(await until(() => signal, 1000));
  page.$("stop").click();
  assert.ok(signal.aborted);
  page.st.respond = null;
  await page.start();
  assert.equal(page.st.sessions.length, 1);
  await page.finish();
});

test("終了時に古い利用上限の照会を中止し、終了後の表示を新しい応答で更新する", async () => {
  const page = await openPage();
  const requests = [];
  page.st.respond = (url, init) => {
    if (url.pathname !== "/api/limits") return;
    requests.push(init.signal);
    if (requests.length === 1) return new Promise(() => {});
    return Response.json({ enabled:true, usedSeconds:120, usedSessions:2, maxMinutes:60, maxSessions:10 });
  };
  await page.start();
  assert.equal(requests[0].aborted, false);
  await page.finish();
  assert.ok(requests[0].aborted);
  assert.equal(requests.length, 2);
  assert.match(page.$("limitText").textContent, /2 \/ 60/);
});

test("マイク交換と再接続で古い入力を切り離し、次の録画に合成音声を持ち越さない", () => {
  const audio = createSessionAudio();
  const sources = [];
  const stream = () => ({ getAudioTracks: () => [{}] });
  const context = {
    createAnalyser: () => ({}),
    createMediaStreamSource() {
      const outputs = new Set();
      sources.push(outputs);
      return { connect: node => outputs.add(node), disconnect: () => outputs.clear() };
    },
    createMediaStreamDestination() {
      const track = { stop() { this.stopped = true; } };
      return { stream: { getAudioTracks: () => [track] } };
    }
  };
  const mic = stream();
  audio.replace(context, "mic", mic);
  const [track] = audio.recordingTracks(context);
  audio.replace(context, "mic", mic);
  audio.replace(context, "remote", stream());
  audio.replace(context, "mic", stream());
  assert.deepEqual(sources.map(nodes => nodes.size), [0, 2, 2]);
  assert.equal(audio.recordingTracks(context)[0], track);
  audio.disconnect();
  assert.ok(track.stopped);
  assert.ok(sources.every(nodes => nodes.size === 0));
  assert.notEqual(audio.recordingTracks(context)[0], track);
  audio.disconnect();
});
