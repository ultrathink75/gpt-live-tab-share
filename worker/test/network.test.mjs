import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import { createNetwork } from "../../public/network.mjs";

function networkForTest(t, temporaryRetryMs) {
  const window = new Window();
  t.after(() => window.close());
  const { document, navigator } = window;
  document.body.innerHTML = '<div id="transferBox"><ul id="transferList"></ul></div><div id="recoveryStatus"></div>';
  const network = createNetwork({ window, document, navigator, Blob, Date, setTimeout, setInterval() {} }, {
    $: id => document.getElementById(id), isConfigured: () => true, refreshLimits() {}, temporaryRetryMs
  });
  return { window, network };
}

test("同時に通信待ちになった送信がすべて終わると、復旧を一度だけ通知できる", async t => {
  const { network, window } = networkForTest(t);
  const tasks = ["a.md", "b.md"].map(name => {
    const transfer = network.transfer({ name:"session" }, name, null, "text");
    const done = network.whenOnline(() => {
      if (!transfer.retries) throw Object.assign(new Error(), { network:true });
      return name;
    }, { since: Date.now, transfer });
    assert.ok(transfer.wake);
    return { transfer, done };
  });
  window.dispatchEvent(new window.Event("online"));
  assert.deepEqual(await Promise.all(tasks.map(task => task.done)), ["a.md", "b.md"]);
  tasks[0].transfer.finish();
  assert.equal(network.consumeRecovery(), false);
  tasks[1].transfer.finish();
  assert.equal(network.consumeRecovery(), true);
  assert.equal(network.consumeRecovery(), false);
});

test("一時障害の待機期限が切れたら再試行せず元のエラーを返す", async t => {
  const { network } = networkForTest(t, 0);
  const transfer = network.transfer({ name:"session" }, "a.md", null, "text");
  const failure = Object.assign(new Error("temporary"), { temporary:true });
  await assert.rejects(network.whenOnline(() => { throw failure; }, { transfer }), e => e === failure);
  assert.equal(transfer.retries, 0);
  transfer.finish();
  assert.equal(network.consumeRecovery(), false);
});
