// 作業履歴：未保存の確認、読み込む量、R2 の記録の削除
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { IDBFactory } from "fake-indexeddb";
import { Window } from "happy-dom";
import * as core from "../../public/history-core.mjs";
import { until } from "./fake-browser.mjs";

const read = (name) => readFileSync(new URL("../../public/" + name, import.meta.url), "utf8");
/** files は「フォルダ名/ファイル名」→ 本文 */
function openHistory(files,storage) {
  const w = new Window({ url: "https://coach.test/history" });
  if (storage) Object.defineProperty(w,"indexedDB",{value:storage});
  const document = w.document;
  document.write(read("history.html").replace(/<link .*?>|<script.*?<\/script>/g, ""));
  const $ = (id) => document.getElementById(id);
  const st = { userId:"owner", agree: true, asked: [], reads: [], puts: [], deletes: [], hold: null, deleteFails: false };
  const trash = new Set();
  async function fetch(path, init) {
    const url = new URL(path, "https://coach.test"), name = url.searchParams.get("name");
    switch (url.pathname) {
      case "/api/config": return Response.json({ userId:st.userId, store: true, storePrefix: "mine/" });
      case "/api/limits": return Response.json({enabled:true,usedAI:st.usedAI||0,maxAI:30});
      case "/api/diary": st.diary=JSON.parse(init.body); return Response.json({diary:"後半"});
      case "/api/history": if(st.pages) return Response.json(st.pages.shift()); await st.listHold?.(init.signal); return Response.json({ files: Object.keys(files).filter(key => trash.has(key.split("/")[0]) === url.searchParams.has("trash")).map((key) => ({ name: key, size: files[key].length, etag:encodeURIComponent(files[key]) })), states:[...trash].map(folder=>({folder,version:"deleted",changed:Date.now()})) });
      case "/api/history/file": {
        st.reads.push(name);
        await st.hold?.(name,init.signal);
        if (!url.searchParams.has("version")) {
          st.verifyHeaders = init.headers;
          if (st.verifyFails) throw new TypeError("offline");
          return new Response(files[name],{headers:{"X-File-Version":encodeURIComponent(files[name])}});
        }
        return new Response(files[name]);
      }
      case "/api/store/put":
        st.puts.push(init.headers["X-File-Version"]);
        if (st.blocked) return Response.json({code:st.blocked,error:"保存先を確認してください"},{status:409});
        if (init.headers["X-File-Version"] !== encodeURIComponent(files[name] ?? "new")) return Response.json({code:"HISTORY_CHANGED",error:"更新されています"},{status:409});
        if (st.lost) { files[name] = init.body; throw new TypeError("offline"); }
        files[name] = init.body; return Response.json({ ok: true, etag:encodeURIComponent(init.body), key: "mine/" + name, size: Buffer.byteLength(init.body) });
      case "/api/history/ai":
        if (st.aiHangs) return new Promise((_, no) => init.signal.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));
        st.sent = JSON.parse(init.body); await st.aiHold?.(); return Response.json({ answer: "回答" });
      case "/api/history/delete": {
        if (st.deleteFails) return Response.json({ error: "失敗" }, { status: 500 });
        const body = JSON.parse(init.body);
        st.deletes.push(body);
        trash.add(body.folder);
        return Response.json({ ok: true, count: body.files.length });
      }
      case "/api/history/restore": {
        trash.delete(JSON.parse(init.body).folder);
        return Response.json({ok:true});
      }
    }
  }
  w.showDirectoryPicker = undefined;
  const globals = {
    ...core, window: w, document, fetch, confirm: (text) => { st.asked.push(text); return st.agree; },
    Option: function (label, value) { const el = document.createElement("option"); el.textContent = label; el.value = value; return el; },
    URL: { createObjectURL: () => "blob:test", revokeObjectURL() {} },
    // AI の時間切れだけを短くする。ほかの長い待ち時間は、試験の終わりを妨げないようにする
    setTimeout: (fn, ms) => ms === 180000 ? setTimeout(fn, 100) : setTimeout(fn, ms).unref(),
    clearTimeout,
  };
  new Function(...Object.keys(globals), read("history.js").replace(/^import .*$/m, ""))(...Object.values(globals));
  const asks = () => { const e = new w.Event("beforeunload", { cancelable: true }); w.dispatchEvent(e); return e.defaultPrevented; };
  const type = (id, text) => { $(id).value = text; return $(id).oninput(); };
  return { w, $, st, asks, type, rows: () => [...$("list").children] };
}
const folder = (i) => "20261220-1" + String(i).padStart(5, "0");

test("HTML を書き出しても、本文を履歴に保存するまでは閉じる前に確認する", async () => {
  const p = openHistory({ [folder(1) + "/diary.md"]: "日記" });
  await p.$("cloud").onclick();
  assert.equal(p.asks(), false);
  p.type("manual", "手順");
  await p.$("export").onclick();
  assert.match(p.$("manualStatus").textContent, /まだ保存していません/);
  assert.equal(p.asks(), true);
  await p.$("save").onclick();
  assert.equal(p.asks(), false);
});

test("開いたときは新しい30件だけ本文を読み、案件は全件、検索は全件を対象にする", async () => {
  const files = {};
  for (let i = 0; i < 80; i++) {
    files[folder(i) + "/transcript.md"] = `- サイト：サイト${i}\n` + (i === 3 ? "領収書を探した" : "作業");
    if (i < 5) files[folder(i) + "/project.json"] = JSON.stringify({ project: "旧案件" });
  }
  const p = openHistory(files);
  await p.$("cloud").onclick();
  const bodies = () => p.st.reads.filter((n) => n.endsWith("transcript.md")).length;
  assert.equal(bodies(), 30);
  assert.equal(p.rows().length, 30);
  assert.match(p.$("stats").textContent,/80 \/ 80 件/);
  assert.equal(p.$("pageInfo").textContent,"1 / 3 ページ");
  // 読んでいない記録も、案件で絞り込め、選ぶと読む
  p.$("filter").value = "+旧案件";
  p.$("filter").onchange();
  assert.equal(p.rows().length, 5);
  assert.ok(await until(() => p.$("title").textContent === "サイト4", 1000));
  assert.equal(bodies(), 31);
  p.$("filter").value = "";
  p.$("filter").onchange();
  await p.$("more").onclick();
  assert.equal(bodies(), 61);
  assert.equal(p.$("pageInfo").textContent,"2 / 3 ページ");
  await p.type("keyword", "領収書");
  assert.equal(p.rows().length, 1);
  assert.equal(bodies(), 80, "同じ記録は読み直さない");
  assert.equal(p.$("more").hidden, true);
  assert.equal(p.$("title").textContent, "サイト3");
});

test("AI 検索は、まだ読んでいない古い記録からも探す", async () => {
  const files = {};
  for (let i = 0; i < 40; i++) files[folder(i) + "/transcript.md"] = i ? "作業" : "領収書を探した";
  const p = openHistory(files);
  await p.$("cloud").onclick();
  p.$("question").value = "領収書はどこ？";
  await p.$("ask").onclick();
  assert.match(p.st.sent.material, /領収書を探した/);
});

test("本文が届く前は編集と保存をさせず、別の記録を選んでも表示を取り違えない", async () => {
  const p = openHistory({ [folder(2) + "/manual.md"]: "新しい本文", [folder(1) + "/manual.md"]: "古い本文" });
  let release;
  const wait = new Promise((r) => { release = r; });
  p.st.hold = (name) => name.startsWith(folder(2)) ? wait : undefined;
  const job = p.$("cloud").onclick();
  assert.ok(await until(() => p.rows().length === 2, 1000));
  assert.equal(p.$("manual").disabled, true);
  await p.$("save").onclick();
  assert.match(p.$("manualStatus").textContent, /読み込みが終わってから/);
  p.rows()[1].click();
  assert.ok(await until(() => p.$("manual").value === "古い本文", 1000));
  release();
  await job;
  assert.equal(p.$("manual").value, "古い本文");
  assert.equal(p.$("manual").disabled, false);
  assert.equal(p.asks(), false);
});

test("R2 の記録は対象を見せて確認してから消し、断られたら何も送らない", async () => {
  const files = { [folder(2) + "/diary.md"]: "b", [folder(2) + "/recording-01.vtt"]: "WEBVTT", [folder(1) + "/diary.md"]: "a" };
  const p = openHistory(files);
  await p.$("cloud").onclick();
  assert.equal(p.$("removal").hidden, false);
  p.st.agree = false;
  await p.$("remove").onclick();
  assert.match(p.st.asked[0], /復元できます[\s\S]+2ファイル[\s\S]+diary\.md[\s\S]+recording-01\.vtt/);
  assert.equal(p.st.deletes.length, 0);
  p.st.agree = true;
  p.st.deleteFails = true;
  await p.$("remove").onclick();
  assert.match(p.$("removeStatus").textContent, /失敗/);
  assert.equal(p.rows().length, 2);
  p.st.deleteFails = false;
  await p.$("remove").onclick();
  assert.deepEqual(p.st.deletes[0].files.map(f=>f.name),["diary.md","recording-01.vtt"]);
  assert.equal(Object.keys(files).length,3);
  assert.equal(p.rows().length, 1);
  assert.equal(p.$("diary").textContent, "a");
  await p.$("remove").onclick();
  assert.equal(p.rows().length, 0);
  assert.equal(p.$("detail").hidden, true);
});

test("AI の返事が来なければ時間切れを知らせ、もう一度試せる", async () => {
  const p = openHistory({ [folder(1) + "/diary.md"]: "領収書" });
  await p.$("cloud").onclick();
  p.st.aiHangs = true;
  p.$("question").value = "領収書";
  await Promise.all([p.$("ask").onclick(), p.$("generate").onclick()]);
  for (const [id, place] of [["ask", "answer"], ["generate", "manualStatus"]]) {
    assert.match(p.$(place).textContent, /時間内に返事がありませんでした/);
    assert.equal(p.$(id).disabled, false);
  }
  assert.equal(p.asks(), false);
  p.st.aiHangs = false;
  await p.$("ask").onclick();
  assert.equal(p.$("answer").textContent, "回答");
});

test("履歴を開いた後に追加した手順書と案件情報も確認して削除する", async () => {
  const files = { [folder(1) + "/diary.md"]: "日記" };
  const p = openHistory(files);
  await p.$("cloud").onclick();
  p.type("manual", "手順");
  await p.$("save").onclick();
  p.$("project").value = "案件";
  await p.$("assign").onclick();
  await p.$("remove").onclick();
  assert.deepEqual(p.st.deletes[0].files.map(f=>f.name), ["diary.md", "manual.md", "project.json"]);
  await p.$("cloud").onclick();
  assert.equal(p.rows().length, 0);
});

test("壊れた案件情報や型が違うファイルを上書きしない", async () => {
  for (const value of ["", "{", '{"project":10}']) {
    const key = folder(1) + "/project.json";
    const files = { [key]: value };
    const p = openHistory(files);
    await p.$("cloud").onclick();
    p.$("project").value = "変更";
    await p.$("assign").onclick();
    assert.match(p.$("message").textContent, /上書きしません/);
    assert.equal(files[key], value);
  }
});

test("削除準備中は入力を止め、キャンセル後に編集を再開できる", async () => {
  const p = openHistory({[folder(1)+"/diary.md"]:"日記"});
  await p.$("cloud").onclick();
  p.st.agree = false;
  const job = p.$("remove").onclick();
  assert.ok(p.$("manual").disabled);
  assert.ok(p.$("project").disabled);
  await job;
  assert.equal(p.$("manual").disabled,false);
  assert.equal(p.$("project").disabled,false);
});

test("他のタブの保存と競合しても編集内容を残し、古い一覧からごみ箱へ移動しない",async () => {
  const key = folder(1)+"/manual.md", files = {[key]:"旧版"};
  const p = openHistory(files);
  await p.$("cloud").onclick();
  p.type("manual","編集中");
  files[key] = "新版";
  await p.$("save").onclick();
  assert.equal(files[key],"新版");
  assert.equal(p.$("manual").value,"編集中");
  assert.equal(p.asks(),true);
  await p.$("remove").onclick();
  assert.equal(p.st.deletes.length,0);
  assert.match(p.$("removeStatus").textContent,/更新/);
});

test("ごみ箱の復元と完全削除の取り消し",async () => {
  const p = openHistory({[folder(1)+"/diary.md"]:"復元対象"});
  await p.$("cloud").onclick();
  await p.$("remove").onclick();
  await p.$("trashLoad").onclick();
  const [restore,purge] = p.$("trashList").querySelectorAll("button");
  p.st.agree=false;
  await purge.onclick();
  assert.match(p.st.asked.at(-1),/元に戻せません/);
  await restore.onclick();
  await p.$("cloud").onclick();
  assert.equal(p.$("diary").textContent,"復元対象");
});

test("競合した案件名を記録の切り替え後にも保持する",async () => {
  const key = folder(2)+"/project.json";
  const files = {[key]:'{"project":"旧名"}',[folder(1)+"/diary.md"]:"別の記録"};
  const p = openHistory(files);
  await p.$("cloud").onclick();
  p.type("project","編集内容");
  files[key]='{"project":"他のタブ"}';
  await p.$("assign").onclick();
  assert.equal(p.asks(),true);
  p.rows()[1].click();
  p.rows()[0].click();
  assert.equal(p.$("project").value,"編集内容");
  assert.equal(JSON.parse(files[key]).project,"他のタブ");
});

function localHistory(files) {
  const p = openHistory({});
  function handle(name) {
    return {kind:"file",name,
      async getFile() { return new File([files[name]],name,{lastModified:100}); },
      async createWritable() {
        let draft;
        return {
          async write(text) { draft = text; p.st.duringWrite?.(); },
          async close() { files[name] = draft; },
          async abort() { p.st.aborted = true; },
        };
      }
    };
  }
  p.w.showDirectoryPicker = async () => ({
    name:folder(1),async *values(){for (const name of Object.keys(files)) yield handle(name);},
    async getFileHandle(name,{create}={}) {
      if (!(name in files)) {
        if (!create) throw new DOMException("missing","NotFoundError");
        files[name] = "";
      }
      return handle(name);
    }
  });
  return p;
}

test("PCの同サイズ・同時刻の外部更新を検出し、明示上書きでも再確認する",async () => {
  const files = {"manual.md":"旧版"};
  const p = localHistory(files);
  await p.$("local").onclick();
  p.type("manual","編集中");
  files["manual.md"] = "新版";
  await p.$("save").onclick();
  const buttons = () => p.$("manualConflict").querySelectorAll("button");
  assert.match(p.$("manualConflict").textContent,/旧版[\s\S]*新版/);
  assert.equal(p.$("manual").value,"編集中");
  assert.ok(p.asks());
  files["manual.md"] = "次版";
  await buttons()[2].onclick();
  assert.equal(files["manual.md"],"次版");
  await buttons()[2].onclick();
  assert.equal(files["manual.md"],"編集中");
  assert.equal(p.asks(),false);
  p.type("manual","追記");
  await p.$("save").onclick();
  assert.equal(files["manual.md"],"追記");
  delete files["manual.md"];
  p.type("manual","削除後");
  await p.$("save").onclick();
  assert.equal(files["manual.md"],undefined);
  assert.match(p.$("manualConflict").textContent,/削除済み/);
});

test("PC保存中の変更を検出して中止し、案件名の競合だけを解消できる",async () => {
  const files = {"manual.md":"最初"};
  const p = localHistory(files);
  await p.$("local").onclick();
  p.type("manual","自分");
  p.st.duringWrite = () => files["manual.md"]="別人";
  await p.$("save").onclick();
  assert.equal(p.st.aborted,true);
  assert.equal(files["manual.md"],"別人");
  files["project.json"] = '{"project":"外部"}';
  p.type("project","案件");
  await p.$("assign").onclick();
  assert.equal(p.$("project").value,"案件");
  p.$("projectConflict").querySelectorAll("button")[1].click();
  assert.equal(p.$("project").value,"外部");
  assert.equal(p.$("manual").value,"自分");
  assert.ok(p.asks());
});

test("保存先の取得中は編集を止め、取得失敗で下書きを破棄しない",async () => {
  const p = openHistory({[folder(1)+"/manual.md"]:"本文"});
  await p.$("cloud").onclick();
  p.type("manual","未保存");
  p.type("project","変更");
  const hold = Promise.withResolvers();
  p.st.listHold = () => hold.promise;
  const job = p.$("cloud").onclick();
  assert.equal(p.$("manual").disabled,true);
  assert.equal(p.$("project").disabled,true);
  await p.$("save").onclick();
  hold.reject(new Error("中断"));
  await job;
  assert.equal(p.$("manual").disabled,false);
  assert.equal(p.$("manual").value,"未保存");
  assert.equal(p.$("project").value,"変更");
  assert.ok(p.asks());
});

test("AIの生成中に別記録へ移動して戻っても古い結果を反映しない",async () => {
  const p = openHistory({[folder(2)+"/diary.md"]:"日記",[folder(1)+"/manual.md"]:"別"});
  await p.$("cloud").onclick();
  p.type("manual","下書き");
  const hold = Promise.withResolvers();
  p.st.aiHold = () => hold.promise;
  const job = p.$("generate").onclick();
  p.rows()[1].click();
  p.rows()[0].click();
  hold.resolve();
  await job;
  assert.equal(p.$("manual").value,"下書き");
});

test("再取得した一覧に読めない記録があれば、破棄確認後も編集を維持する",async () => {
  const p = openHistory({[folder(1)+"/manual.md"]:"最初"});
  await p.$("cloud").onclick();
  p.type("manual","編集中");
  p.st.hold = () => {throw new Error("offline");};
  await p.$("cloud").onclick();
  assert.match(p.$("notice").textContent,/残しました/);
  assert.equal(p.$("manual").value,"編集中");
  assert.equal(p.$("manual").disabled,false);
  assert.ok(p.asks());
});

test("R2の比較後に再更新されても上書きせず、確認した版だけを置き換える",async () => {
  const key = folder(1)+"/manual.md", files = {[key]:"旧版"};
  const p = openHistory(files);
  await p.$("cloud").onclick();
  p.type("manual","編集中");
  files[key] = "新版";
  await p.$("save").onclick();
  const panel = p.$("manualConflict");
  assert.match(panel.textContent,/旧版[\s\S]*現在のR2[\s\S]*新版/);
  assert.equal(p.st.verifyHeaders["X-Store-Prefix"],"mine%2F");
  const overwrite = () => panel.querySelectorAll("button")[2].onclick();
  p.st.agree = false;
  await overwrite();
  assert.equal(p.st.puts.length,1);
  p.st.agree = true;
  files[key] = "次版";
  await overwrite();
  assert.equal(files[key],"次版");
  assert.match(panel.textContent,/次版/);
  assert.equal(p.$("manual").value,"編集中");
  await overwrite();
  assert.equal(files[key],"編集中");
  assert.equal(panel.hidden,true);
  assert.equal(p.asks(),false);
  p.type("manual","追記");
  await p.$("save").onclick();
  assert.equal(files[key],"追記");
});

test("R2の案件名だけを採用しても手順書の編集を保持する",async () => {
  const key = folder(1)+"/project.json", files = {[key]:'{"project":"旧名"}'};
  const p = openHistory(files);
  await p.$("cloud").onclick();
  p.type("manual","編集中");
  p.type("project","下書き");
  files[key] = '{"project":"更新後"}';
  await p.$("assign").onclick();
  p.$("projectConflict").querySelectorAll("button")[1].click();
  assert.equal(p.$("project").value,"更新後");
  assert.equal(p.$("manual").value,"編集中");
  assert.ok(p.asks());
  p.type("project","次の案件");
  await p.$("assign").onclick();
  assert.equal(JSON.parse(files[key]).project,"次の案件");
});

test("R2保存の応答だけが消えた場合、再送せず照合し、確認中の追加編集を残す",async () => {
  const key = folder(1)+"/manual.md", files = {[key]:"旧版"};
  const p = openHistory(files);
  await p.$("cloud").onclick();
  p.type("manual","初回の編集");
  p.st.lost = true;
  p.st.hold = () => p.type("manual","確認中の編集");
  await p.$("save").onclick();
  assert.equal(files[key],"初回の編集");
  assert.equal(p.st.puts.length,1);
  assert.match(p.$("manualStatus").textContent,/追加編集は未保存/);
  assert.ok(p.asks());
  p.st.lost = false;
  await p.$("save").onclick();
  assert.equal(files[key],"確認中の編集");
  assert.equal(p.asks(),false);
});

test("R2再照合失敗・完全削除・保存先変更では別名保存だけを提示する",async () => {
  for (const blocked of [null,"STORE_CHANGED","FOLDER_PURGED"]) {
    const key = folder(1)+"/manual.md", files = {[key]:"旧版"};
    const p = openHistory(files);
    await p.$("cloud").onclick();
    p.type("manual","編集中");
    files[key] = "別の編集";
    p.st.blocked = blocked;
    p.st.verifyFails = true;
    await p.$("save").onclick();
    assert.equal(p.st.reads.length,blocked ? 1 : 2);
    assert.equal(p.$("manual").value,"編集中");
    assert.ok(p.asks());
    const buttons = p.$("manualConflict").querySelectorAll("button");
    assert.equal(buttons.length,1);
    assert.match(buttons[0].textContent,/別名/);
  }
});

async function draftsPage(files,db,user="owner") {
  const p = openHistory(files,db);
  p.st.userId = user;
  await p.$("cloud").onclick();
  assert.equal(p.$("keepDrafts").checked,false);
  p.$("keepDrafts").checked = true;
  await p.$("keepDrafts").onchange();
  return p;
}
async function backedUp(p) {
  p.w.dispatchEvent(new p.w.Event("pagehide"));
  assert.ok(await until(()=>p.$("draftStatus").textContent.includes("端末に保存しました"),1500),p.$("draftStatus").textContent);
}
test("下書きは初期オフ。復元しても自動送信せず、保存した項目だけ控えから外す",async () => {
  const db = new IDBFactory(), key = folder(1)+"/manual.md", files = {[key]:"元"};
  const first = openHistory(files,db);
  await first.$("cloud").onclick();
  first.type("manual","保存しない");
  first.w.dispatchEvent(new first.w.Event("pagehide"));
  const a = await draftsPage(files,db);
  assert.equal(a.$("draftList").children.length,0);
  a.type("manual","作業中");
  a.type("project","案件A");
  await backedUp(a);
  const b = await draftsPage(files,db);
  assert.equal(b.$("manual").value,"元");
  await b.$("draftList").querySelector("button").onclick();
  assert.equal(b.$("manual").value,"作業中");
  assert.equal(b.$("project").value,"案件A");
  assert.ok(b.asks());
  assert.equal(b.st.puts.length,0);
  await b.$("save").onclick();
  await b.$("refreshDrafts").onclick();
  const c = await draftsPage(files,db);
  assert.match(c.$("draftList").textContent,/案件A/);
  assert.doesNotMatch(c.$("draftList").textContent,/作業中/);
  await c.$("draftList").querySelector("button").onclick();
  await c.$("assign").onclick();
  await c.$("refreshDrafts").onclick();
  assert.equal(c.$("draftList").children.length,0);
  assert.equal(c.asks(),false);
});

test("下書きは利用者・会話別。元ファイル更新時は警告し、復元の取り消しでも残す",async () => {
  const db = new IDBFactory(), key = folder(1)+"/manual.md", files = {[key]:"元"};
  const a = await draftsPage(files,db);
  a.type("manual","未送信");
  await backedUp(a);
  for (const p of [await draftsPage(files,db,"other"),await draftsPage({[folder(2)+"/manual.md"]:"元"},db)]) {
    assert.equal(p.$("draftList").children.length,0);
  }
  files[key]="外部更新";
  const b = await draftsPage(files,db);
  assert.match(b.$("draftList").textContent,/元のファイルが変更/);
  b.st.agree = false;
  await b.$("draftList").querySelector("button").onclick();
  assert.equal(b.$("manual").value,"外部更新");
  b.st.agree = true;
  await b.$("draftList").querySelectorAll("button")[1].onclick();
  assert.equal(b.$("draftList").children.length,0);
  assert.equal(files[key],"外部更新");
});

test("別タブの古い一覧から下書きを削除・復元できず、同じ会話で並行編集できる",async () => {
  const db = new IDBFactory(), files = {[folder(1)+"/diary.md"]:"日記"};
  const a = await draftsPage(files,db);
  a.type("manual","初版");
  await backedUp(a);
  const b = await draftsPage(files,db);
  a.type("manual","新版");
  await backedUp(a);
  const actions = b.$("draftList").querySelectorAll("button");
  await actions[0].onclick();
  assert.equal(b.$("manual").value,"");
  await actions[1].onclick();
  assert.match(b.$("draftStatus").textContent,/更新してください/);
  b.type("project","並行編集");
  await backedUp(b);
  const c = await draftsPage(files,db);
  assert.equal(c.$("draftList").children.length,2);
  assert.match(c.$("draftList").textContent,/新版/);
  assert.match(c.$("draftList").textContent,/並行編集/);
});

test("IndexedDBを使えないときも通常の履歴保存と離脱確認が機能する",async () => {
  const files = {[folder(1)+"/diary.md"]:"日記"};
  const p = await draftsPage(files,{open(){throw new Error("blocked");}});
  assert.match(p.$("draftStatus").textContent,/利用できません/);
  p.type("manual","残す");
  assert.ok(p.asks());
  await p.$("save").onclick();
  assert.equal(files[folder(1)+"/manual.md"],"残す");
  assert.equal(p.asks(),false);
});

test("元の会話がなくても本人の下書きだけを確認して整理できる",async () => {
  const db = new IDBFactory(), files = {[folder(1)+"/diary.md"]:"日記"};
  for (const user of ["owner","other"]) {
    const p = await draftsPage(files,db,user);
    p.type("manual",user);
    await backedUp(p);
  }
  const a = openHistory({},db);
  a.st.agree = false;
  await a.$("clearDrafts").onclick();
  assert.match(a.$("clearStatus").textContent,/取り消し/);
  a.st.agree = true;
  await a.$("clearDrafts").onclick();
  assert.match(a.$("clearStatus").textContent,/1 件を削除/);
  assert.equal((await draftsPage(files,db)).$("draftList").children.length,0);
  assert.equal((await draftsPage(files,db,"other")).$("draftList").children.length,1);
});

test("AIの生成結果も端末に残り、編集を元に戻すと不要な控えが消える",async () => {
  const db = new IDBFactory(), files = {[folder(1)+"/diary.md"]:"日記"};
  const a = await draftsPage(files,db);
  await a.$("generate").onclick();
  await backedUp(a);
  assert.match((await draftsPage(files,db)).$("draftList").textContent,/回答/);
  a.type("manual","");
  a.w.dispatchEvent(new a.w.Event("pagehide"));
  assert.ok(await until(()=>a.$("draftStatus").textContent.includes("未保存のテキストはありません"),1000));
  assert.equal((await draftsPage(files,db)).$("draftList").children.length,0);
});

test("期間外の本文を検索せず、日付の両端とピン留めを反映し、録画容量を集計する",async()=>{
  const files={"20261201-100000/transcript.md":"領収書","20261201-100000/recording-01.webm":"a".repeat(2048)};
  for(let i=0;i<65;i++) files[folder(i)+"/transcript.md"]="作業";
  const p=openHistory(files);
  await p.$("cloud").onclick();
  await p.type("keyword","領収書");
  assert.equal(p.st.reads.length,30);
  assert.equal(p.$("searchAll").hidden,false);
  p.$("fromDate").value=p.$("toDate").value="2026-12-01";
  await p.$("fromDate").onchange();
  assert.equal(p.st.reads.filter(n=>n.endsWith(".md")).length,31);
  assert.equal(p.rows().length,1);
  assert.match(p.$("recordingSize").textContent,/2 KiB/);
  assert.ok(p.st.reads.every(n=>!n.endsWith(".webm")));
  p.$("pin").click();
  p.$("clearFilters").click();
  assert.match(p.rows()[0].textContent,/★.*2026\/12\/01/);
  await p.$("cloud").onclick();
  assert.match(p.rows()[0].textContent,/★/);
  p.$("onlyPinned").checked=true;
  await p.$("onlyPinned").onchange();
  assert.equal(p.rows().length,1);
  p.$("pin").click();
  assert.equal(p.rows().length,0);
  p.$("clearFilters").click();
  p.$("fromDate").value="2026-12-21";
  p.$("toDate").value="2026-12-20";
  await p.$("toDate").onchange();
  assert.match(p.$("searchState").textContent,/開始日以降/);
});

test("検索の中止で通信と未着手の読込を止め、再検索時は失敗の印を残さない",async()=>{
  const files={};
  for(let i=0;i<100;i++) files[folder(i)+"/transcript.md"]=i===0?"領収書":"作業";
  const p=openHistory(files);
  await p.$("cloud").onclick();
  let aborted=0;
  p.st.hold=(_,signal)=>new Promise((resolve,reject)=>{
    signal.addEventListener("abort",()=>{aborted++;reject(signal.reason);},{once:true});
  });
  await p.type("keyword","領収書");
  const scan=p.$("searchAll").onclick();
  assert.ok(await until(()=>p.st.reads.length===34,500));
  p.$("cancelSearch").click();
  await scan;
  assert.equal(aborted,4);
  assert.equal(p.st.reads.length,34);
  p.st.hold=null;
  await p.$("searchAll").onclick();
  assert.equal(p.rows().length,1);
  assert.doesNotMatch(p.$("notice").textContent,/⚠/);
  assert.equal(p.st.reads.length,104);
});

test("ページを戻すと先読み中の本文だけを中断し、選んだ記録は読み直せる",async()=>{
  const files={};
  for(let i=0;i<61;i++) files[folder(i)+"/transcript.md"]="- サイト：案件"+i;
  const p=openHistory(files);
  await p.$("cloud").onclick();
  let aborts=0;
  p.st.hold=(_,signal)=>signal && new Promise((resolve,reject)=>{
    signal.addEventListener("abort",()=>{aborts++;reject(signal.reason);},{once:true});
  });
  const next=p.$("more").onclick();
  p.rows()[0].click();
  p.st.hold=null; // 選択に伴う再取得は応答する
  await p.$("prevPage").onclick();
  await next;
  assert.equal(aborts,4);
  assert.ok(await until(()=>p.$("title").textContent==="案件30",500));
  assert.equal(p.$("pageInfo").textContent,"1 / 3 ページ");
  assert.doesNotMatch(p.$("message").textContent,/読み込めない/);
});

test("AI検索の本文取得中に条件を変えたら、対象外の記録を送信しない",async()=>{
  const files={};
  for(let i=0;i<50;i++) files[folder(i)+"/transcript.md"]="領収書";
  const p=openHistory(files);
  await p.$("cloud").onclick();
  p.st.hold=(_,signal)=>new Promise((resolve,reject)=>{
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
  });
  p.$("question").value="領収書";
  const ai=p.$("ask").onclick();
  p.$("fromDate").value="2026-12-21";
  await p.$("fromDate").onchange();
  await ai;
  assert.equal(p.st.sent,undefined);
  assert.equal(p.rows().length,0);
  assert.equal(p.$("ask").disabled,false);
});

test("週報は年をまたぐ月曜から日曜、日報は当日だけを確認後に送信する",async()=>{
  const p=openHistory({
    "20261228-110000/diary.md":"月曜の開始",
    "20270101-110000/diary.md":"当日の確認",
    "20270103-110000/diary.md":"日曜の終了",
    "20270104-110000/diary.md":"翌週の内容"
  });
  await p.$("cloud").onclick();
  p.$("reportDate").value="2027-01-01";
  p.$("reportKind").value="weekly";
  p.st.agree=false;
  await p.$("makeReport").onclick();
  assert.equal(p.st.sent,undefined);
  p.st.agree=true;
  await p.$("makeReport").onclick();
  assert.equal(p.st.sent.kind,"weekly");
  assert.match(p.st.sent.material,/月曜の開始.*当日の確認.*日曜の終了/s);
  assert.doesNotMatch(p.st.sent.material,/翌週/);
  p.$("reportKind").value="daily";
  await p.$("makeReport").onclick();
  assert.equal(p.st.sent.kind,"daily");
  assert.match(p.st.sent.material,/当日の確認/);
  assert.doesNotMatch(p.st.sent.material,/月曜|日曜|翌週/);
  p.$("manualTemplate").value="checklist";
  await p.$("generate").onclick();
  assert.equal(p.st.sent.template,"checklist");
});

test("R2の境界をまたぐ会話は揃ってから表示し、同じ版の本文を再取得しない",async()=>{
  const files={[folder(1)+"/diary.md"]:"前",[folder(2)+"/diary.md"]:"後",[folder(2)+"/manual.md"]:"手順"};
  const p=openHistory(files);
  const rows=Object.entries(files).map(([name,text])=>({name,etag:encodeURIComponent(text),size:text.length}));
  p.st.pages=[{files:rows.slice(0,2),cursor:"next"},{files:rows.slice(2)}];
  p.$("paged").checked=true;
  await p.$("cloud").onclick();
  assert.equal(p.rows().length,1);
  assert.equal(p.$("fetchMore").hidden,false);
  await p.$("fetchMore").onclick();
  assert.equal(p.rows().length,2);
  assert.equal(p.$("diary").textContent,"前");
  p.rows()[0].click();
  assert.equal(p.$("manual").value,"手順");
  assert.equal(p.st.reads.length,3);
  delete p.st.pages;
  files[folder(2)+"/manual.md"]="新版";
  await p.$("cloud").onclick();
  assert.equal(p.st.reads.length,4);
  assert.equal(p.$("manual").value,"新版");
});

test("控えにある未完了の日記を再開し、完成したら元会話を控えから外す",async()=>{
  const p=openHistory({},new IDBFactory());
  const db=core.library(p.w,"owner");
  const parts=["前半","後半"].map(text=>[{who:"you",time:"10:00:00",text}]);
  const {results}=core.planDiary({},parts);
  results[0].text="最初の部";
  await db.put({id:"x",title:"日記",parts,context:{},marks:[],results});
  await p.$("workLoad").onclick();
  assert.equal(p.$("workResume").hidden,false,p.$("workStatus").textContent);
  await p.$("workResume").onclick();
  assert.deepEqual(p.st.diary.transcript,parts[1]);
  const row=await db.get("x");
  assert.match(row.text,/最初の部.*後半/s);
  assert.equal(row.parts,undefined);
  assert.deepEqual(await core.library(p.w,"other").list(),[]);
  await p.$("workRemove").onclick();
  assert.equal(await db.get("x"),undefined);
});

test("手順書を保存前の版に戻す操作は編集欄だけを更新する",async()=>{
  const key=folder(1)+"/manual.md",files={[key]:"元の本文"};
  const p=openHistory(files,new IDBFactory());
  await p.$("cloud").onclick();
  p.$("keepVersions").checked=true;
  p.type("manual","新しい本文");
  await p.$("save").onclick();
  await p.$("workLoad").onclick();
  await p.$("workApply").onclick();
  assert.equal(p.$("manual").value,"元の本文",p.$("workStatus").textContent);
  assert.equal(files[key],"新しい本文");
});

test("日報は同じ資料での再送を省き、編集した本文を別版として残せる",async()=>{
  const p=openHistory({[folder(1)+"/diary.md"]:"開始"},new IDBFactory());
  await p.$("cloud").onclick();
  p.$("reportDate").value="2026-12-20";
  await p.$("makeReport").onclick();
  assert.match(p.$("reportText").value,/回答/);
  p.st.sent=null;
  await p.$("makeReport").onclick();
  assert.equal(p.st.sent,null);
  p.type("reportText","確認済みの日報");
  await p.$("keepReport").onclick();
  assert.equal(p.$("workText").value,"確認済みの日報");
});

test("R2の追加取得は選択・絞り込み・未保存の編集を保持する",async()=>{
  const files={[folder(1)+"/manual.md"]:"原文",[folder(2)+"/manual.md"]:"別の記録"};
  const p=openHistory(files);
  p.st.pages=[{files:Object.keys(files).map(name=>({name,etag:"1",size:6})),cursor:"more"},{files:[]}];
  p.$("paged").checked=true;
  await p.$("cloud").onclick();
  p.type("manual","編集内容");
  p.$("fromDate").value="2026-12-01";
  await p.$("fromDate").onchange();
  await p.$("fetchMore").onclick();
  assert.equal(p.$("fromDate").value,"2026-12-01");
  assert.equal(p.$("manual").value,"編集内容");
  assert.equal(p.st.asked.length,0);
  assert.equal(p.rows().length,2);
  assert.equal(p.asks(),true);
});

test("別利用者に切り替えたときは新しいR2一覧が空でも旧利用者の控えを閉じる",async()=>{
  const p=openHistory({},new IDBFactory());
  await core.library(p.w,"owner").put({id:"a",title:"旧利用者",text:"元のメモ"});
  await p.$("workLoad").onclick();
  assert.equal(p.$("workText").value,"元のメモ");
  p.st.userId="second";
  await p.$("cloud").onclick();
  assert.equal(p.$("workEditor").hidden,true);
  assert.equal(p.$("workText").value,"");
  assert.equal(p.$("workList").children.length,0);
});

test("一覧の案件名で個別取得を省略し、旧形式は本文を読み、案件編集には元の版を使う",async()=>{
  const files={},entries=[];
  for(let i=0;i<100;i++){
    const name=folder(i)+"/project.json",project="案件"+i;
    files[name]=JSON.stringify({project});
    entries.push({name,project:i===0?undefined:project,size:Buffer.byteLength(files[name]),etag:encodeURIComponent(files[name])});
  }
  const p=openHistory(files);
  p.st.pages=[{files:entries}];
  await p.$("cloud").onclick();
  assert.deepEqual(p.st.reads,[folder(0)+"/project.json"]);
  assert.match(p.$("listStats").textContent,/個別取得 1 回/);
  p.st.pages=[{files:entries}];
  await p.$("cloud").onclick();
  assert.match(p.$("listStats").textContent,/個別取得 0 回/);
  assert.deepEqual(p.st.reads,[folder(0)+"/project.json"]);
  assert.equal(p.$("project").value,"案件99");
  assert.ok([...p.$("filter").options].some(option=>option.value==="+案件0"));
  p.type("project","変更");
  await p.$("assign").onclick();
  assert.equal(p.st.puts[0],entries[99].etag);
  assert.equal(JSON.parse(files[entries[99].name]).project,"変更");
});

test("全文検索は残りの記録を待たず一致した記録を一覧に表示する",async()=>{
  const files={};
  for(let i=0;i<80;i++) files[folder(i)+"/diary.md"]=i===49?"# 最初の一致":"該当なし";
  const p=openHistory(files);
  await p.$("cloud").onclick();
  await p.type("keyword","最初の一致");
  const hold=Promise.withResolvers();
  p.st.hold=name=>name.startsWith(folder(49)) ? undefined : hold.promise;
  const scan=p.$("searchAll").onclick();
  try {
    assert.ok(await until(()=>p.rows().length===1,800));
    assert.equal(p.$("cancelSearch").hidden,false);
  } finally { hold.resolve(); await scan; }
  assert.equal(p.$("title").textContent,"最初の一致");
});

test("R2一覧の途中で中止すると後続の通信を止め、編集中の記録に戻る",async()=>{
  const p=openHistory({[folder(1)+"/manual.md"]:"元の手順"});
  await p.$("cloud").onclick();
  p.type("manual","未保存の手順");
  p.type("project","編集中");
  let request;
  p.st.listHold=signal=>new Promise((resolve,reject)=>{
    request=signal;
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
  });
  const job=p.$("cloud").onclick();
  assert.ok(await until(()=>request,500));
  assert.equal(p.$("listBar").hidden,false);
  p.$("cancelList").click();
  await job;
  assert.ok(request.aborted);
  assert.equal(p.$("listBar").hidden,true);
  assert.match(p.$("notice").textContent,/中止/);
  assert.equal(p.$("manual").value,"未保存の手順");
  assert.equal(p.$("manual").disabled,false);
  assert.equal(p.$("project").value,"編集中");
  assert.ok(p.asks());
});

test("続きの案件確認を中止しても境界の記録に中止分が混ざらず再取得できる",async()=>{
  const first=folder(1)+"/diary.md", second=folder(2)+"/diary.md", project=folder(2)+"/project.json";
  const p=openHistory({[first]:"前",[second]:"次",[project]:'{"project":"破棄対象"}'});
  const row=name=>({name,etag:"1",size:3});
  p.st.pages=[{files:[row(first),row(second)],cursor:"next"},{files:[row(project)]},{files:[row(folder(3)+"/diary.md")]}];
  p.$("paged").checked=true;
  await p.$("cloud").onclick();
  let pending;
  p.st.hold=(_,signal)=>new Promise((resolve,reject)=>{
    pending=signal;
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
  });
  const job=p.$("fetchMore").onclick();
  assert.ok(await until(()=>pending,500));
  assert.match(p.$("listProgress").textContent,/案件名.*0 \/ 1/);
  p.$("cancelList").click();
  await job;
  assert.ok(pending.aborted);
  assert.equal(p.rows().length,1);
  assert.equal(p.$("fetchMore").hidden,false);
  p.st.hold=null;
  await p.$("fetchMore").onclick();
  assert.equal(p.rows().length,3);
  assert.equal(p.$("diary").textContent,"前");
  assert.equal(p.st.reads.filter(name=>name===project).length,1);
  assert.doesNotMatch(p.$("filter").textContent,/破棄対象/);
});
