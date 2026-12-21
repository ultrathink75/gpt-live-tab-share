import { getEventListeners } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { openPage, until } from "./fake-browser.mjs";
import { createMotionMonitor } from "../../public/video-motion.mjs";
import { setupMiniWindow } from "../../public/mini-window.mjs";

test("休止中にタブから画面全体に変わった映像を送信し直さない", async () => {
  const page = await openPage();
  await page.start();
  try {
    const track = page.st.screenTracks[0];
    assert.ok(getEventListeners(track, "ended").length);
    await page.pause();
    assert.equal(page.st.sentTracks.at(-1), null);
    track.getSettings = () => ({ displaySurface: "monitor" });
    page.$("next").click();
    assert.ok(await until(() => track.readyState === "ended", 500));
    assert.equal(getEventListeners(track, "ended").length, 0);
    assert.deepEqual(page.st.sentTracks.filter(Boolean), [track]);
    assert.equal(page.$("preview").srcObject, null);
    assert.match(page.$("videoStatus").textContent, /選び直してください/);
  } finally { await page.finish(); }
});

function monitor() {
  const frames = [];
  let timeout, closed = 0, draws = 0;
  const context = {
    drawImage() { draws++; },
    getImageData() { return { data: new Uint8Array(96 * 54 * 4) }; }
  };
  const motion = createMotionMonitor({
    window: { ImageCapture: class { grabFrame() {
      const frame = Promise.withResolvers();
      frames.push(frame);
      return frame.promise;
    } } },
    document: { createElement: () => ({ getContext: () => context }) },
    Date: { now: () => 100 },
    setTimeout(fn) { timeout = fn; }
  }, { log() {}, markActive() {} });
  return {
    motion, expire: () => timeout(), get requests() { return frames.length; },
    deliver: (index = 0) => frames[index].resolve({ close() { closed++; } }),
    check(count = 1, drawn = 0) { assert.equal(closed, count); assert.equal(draws, drawn); }
  };
}

test("共有の切り替え前に要求したフレームは判定に使わず解放する", async () => {
  const capture = monitor();
  const result = capture.motion.sample({}, "screen");
  capture.motion.reset();
  const next = capture.motion.sample({}, "screen");
  assert.equal(capture.requests, 2);
  assert.equal(await result, null);
  capture.deliver(1);
  assert.equal(await next, 0);
  capture.deliver();
  await Promise.resolve();
  capture.check(2, 1);
});

test("取得期限を過ぎても同じ映像の要求を重ねず、遅れたフレームを解放する", async () => {
  const capture = monitor();
  const track = {};
  const result = capture.motion.sample(track, "screen");
  capture.expire();
  assert.equal(await result, null);
  for (let i = 0; i < 50; i++) assert.equal(await capture.motion.sample(track, "screen"), null);
  assert.equal(capture.requests, 1);
  capture.deliver();
  await Promise.resolve();
  capture.check();
  const retry = capture.motion.sample(track, "screen");
  capture.deliver(1);
  assert.equal(await retry, 0);
  capture.check(2, 1);
});

test("小窓を開く操作が重なっても一度だけ開き、閉じると操作部を元に戻す", async t => {
  const main = new Window(), mini = new Window();
  t.after(() => { main.close(); mini.close(); });
  const document = main.document;
  const ui = {};
  for (const id of ["mini", "miniHome", "pip", "status"]) ui[id] = document.createElement("div");
  ui.miniHome.append(ui.mini);
  let requests = 0, actions = 0;
  const window = { documentPictureInPicture: { async requestWindow() { requests++; return mini; } } };
  setupMiniWindow({ window, document }, { ui, markActive() { actions++; } });
  await Promise.all([ui.pip.onclick(), ui.pip.onclick()]);
  assert.equal(requests, 1);
  assert.equal(ui.mini.parentNode, mini.document.body);
  mini.dispatchEvent(new mini.Event("keydown"));
  assert.equal(actions, 1);
  mini.dispatchEvent(new mini.Event("pagehide"));
  assert.equal(ui.mini.parentNode, ui.miniHome);
  assert.equal(ui.pip.textContent, "小窓を出す");
});
