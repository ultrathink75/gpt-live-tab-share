import { test } from "node:test";
import assert from "node:assert/strict";
import { openPage } from "./fake-browser.mjs";
import { createTextSaves } from "../../public/text-saves.mjs";

const settings = page => JSON.parse(page.window.localStorage.getItem("tabCoachSettings.v1"));

test("保存先を記憶できなくても今回の文字起こしはPCに保存し、次回の自動選択は無効にする", async () => {
  const page = await openPage({ r2: false, db: { open() { throw new Error("unavailable"); } } });
  await page.$("pickFolder").onclick();
  assert.equal(page.$("saveLocal").checked, true);
  assert.match(page.$("status").textContent, /保存先を記憶できなかった/);
  page.$("autoRec").click();
  page.$("autoRec").click();
  assert.equal(settings(page).saveLocal, false);
  await page.start();
  page.say("今回の記録");
  await page.finish();
  const path = page.st.closedFiles.find(name => name.endsWith("/transcript.md"));
  assert.ok(path);
  assert.match(page.st.files[path].join(""), /今回の記録/);
});

test("先に開いたフォルダ選択画面が遅れて返っても新しい選択を維持する", async () => {
  const page = await openPage();
  const first = Promise.withResolvers();
  page.window.showDirectoryPicker = () => first.promise;
  const delayed = page.$("pickFolder").onclick();
  page.window.showDirectoryPicker = async () => ({ name: "新しい保存先" });
  await page.$("pickFolder").onclick();
  first.resolve({ name: "古い保存先" });
  await delayed;
  assert.match(page.$("folderName").textContent, /新しい保存先/);
  assert.equal(settings(page).saveLocal, true);
});

test("保存の準備で例外が起きても次の文字起こしの保存を妨げない", async () => {
  const session = { root: {}, version: 1, spoken: 1, kept: 0 };
  const saved = [];
  let failed = false;
  const saves = createTextSaves({ Date, setTimeout }, {
    ui: { saveText: {} }, S: { autoText: { addEventListener() {} } },
    getSession: () => session,
    transcript: { records: [{}], transcriptMarkdown: () => "記録" + session.version },
    storage: { writeLocalText: async (_, name, text) => saved.push([name, text]) },
    saveState: { unsaved: new Set(), trackSave: job => job, reportSave() {} },
    network: {},
    pendingFiles: {
      stagePending() {
        if (!failed) { failed = true; throw new Error("準備失敗"); }
      },
      noteSaved() {}
    }
  });
  Object.assign(session, saves.createQueues());
  await assert.rejects(saves.saveTranscript("manual"), /準備失敗/);
  assert.equal(session.localSave.pending, 0);
  session.version++;
  await saves.saveTranscript("manual");
  assert.deepEqual(saved, [["transcript.md", "記録2"]]);
  assert.equal(session.localSave.saved, 2);
  assert.equal(session.localSave.pending, 0);
});

test("R2 併用時も PC の許可切れを示し、保存先には利用可能なものだけを表示する", async () => {
  const page = await openPage({r2:true});
  page.window.showDirectoryPicker = async () => ({name:"記録", queryPermission:async()=>"denied"});
  await page.$("pickFolder").onclick();
  assert.equal(page.$("startDestination").textContent,"PC + R2");
  await page.start();
  page.say("確認");
  await page.finish();
  assert.equal(page.$("startDestination").textContent,"R2");
  assert.match(page.$("saveHint").textContent,/PCフォルダの許可/);
});

test("前回の保存先の復元が応答しなくても開始でき、遅い復元は新しい保存先を変更しない",async()=>{
  let request;
  const page=await openPage({r2:false,db:{open(){return request={};}}});
  assert.equal(page.$("start").disabled,false);
  assert.match(page.$("folderName").textContent,/応答しません/);
  const stalled=request;
  page.window.showDirectoryPicker=async()=>({name:"再選択"});
  page.$("pickFolder").click();
  await new Promise(resolve=>setTimeout(resolve,10));
  stalled.result={transaction(){
    const tx={objectStore:()=>({get:()=>({result:{name:"前回",queryPermission:async()=>"granted"}})})};
    setTimeout(()=>tx.oncomplete());
    return tx;
  }};
  stalled.onsuccess();
  request.onerror();
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.match(page.$("folderName").textContent,/再選択/);
});
