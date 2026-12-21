import { test } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { createPendingStore } from "../../public/pending-store.mjs";
import { createPendingIntegrity } from "../../public/pending-integrity.mjs";

function openStore(indexedDB = new IDBFactory()) {
  const integrity = createPendingIntegrity({ Blob, Date });
  return createPendingStore({ indexedDB, IDBKeyRange, navigator: { locks: {} }, Blob }, integrity);
}

const key = ["files/", "session", "transcript.md"];
const draft = [...key, 0];

test("下書きの削除で同期例外が起きても確定版だけを書き込まない", async t => {
  const store = openStore();
  await store.put("前回の確定版", key);
  await store.put("下書き", draft);
  const remove = t.mock.method(IDBObjectStore.prototype, "delete", () => {
    throw new Error("下書きを削除できません");
  });
  await assert.rejects(store.finalizeText("更新版", key), /下書きを削除できません/);
  remove.mock.restore();
  assert.equal(await store.get(key), "前回の確定版");
  assert.equal(await store.get(draft), "下書き");
  await store.finalizeText("更新版", key);
  assert.equal(await store.get(key), "更新版");
  assert.equal(await store.get(draft), undefined);
});

test("送信済みの印を記録した直後に別タブが保存した新版を削除しない", async () => {
  const db = new IDBFactory();
  const first = openStore(db), second = openStore(db);
  const old = { format:"text", text:"旧版", copyId:"old" };
  const next = { format:"text", text:"新版", copyId:"new" };
  await first.finalizeText(old, key);
  assert.equal(await first.markSent(key, old.copyId), true);
  assert.equal(await second.alreadySent(key, old.copyId), true);
  await second.finalizeText(next, key);
  assert.equal(await first.removePending(key, old.copyId), false);
  assert.equal(await first.alreadySent(key, next.copyId), false);
  assert.deepEqual(await first.get(key), next);
});

test("送信済みの印を端末に書けない場合の記録は同じタブの同じ版だけに適用する", async () => {
  const db = new IDBFactory();
  const first = openStore(db), second = openStore(db);
  first.rememberSent(key, "old");
  assert.equal(await first.alreadySent(key, "old"), true);
  assert.equal(await first.alreadySent(key, "new"), false);
  assert.equal(await second.alreadySent(key, "old"), false);
});

test("同じバイト数の日本語への差し替えを検出し、旧形式の文字列は読み込める", async () => {
  const integrity = createPendingIntegrity({ Blob, Date });
  const saved = await integrity.pendingText("修正前");
  assert.equal(await integrity.textProblem(saved), undefined);
  assert.match(await integrity.textProblem({ ...saved, text:"修正後" }), /チェックサム/);
  assert.equal(await integrity.textProblem("旧形式"), undefined);
});
