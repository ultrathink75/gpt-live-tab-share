import { bounded, writeText } from "./local-io.mjs";
export function createFileStorage(browser, {
  $, ui, S, val, getSession, isStoreEnabled, saveSettings, log
}) {
  const { window, document, URL, Blob, setTimeout } = browser;
  let rootDir = null, rootOk = false;
  let selection = 0, remembered = true, restoreDelayed = false;

  function download(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }
  function downloadText(session, name, text) {
    const type = name.endsWith(".vtt") ? "text/vtt" : "text/markdown;charset=utf-8";
    download(new Blob([text], { type }), `${session.name}-${name}`);
    session.results.set(name + " / 端末", "ダウンロード開始");
    return "ダウンロード";
  }

  // 自動で残す設定なのに保存先が使えないとき、はじめる前から知らせる（保存先は会話の途中では変えられないため）
  function saveProblem() {
    if (!val("autoText") && !val("autoRec")) return "";
    if (isStoreEnabled() && val("saveR2")) {
      return val("saveLocal") && rootDir && !rootOk
        ? "PCフォルダの許可が切れています。保存先は現在R2のみです。PCにも保存するには「フォルダを使う」を押してください。" : "";
    }
    if (val("saveLocal") && rootDir) return rootOk ? "" : "保存先のフォルダの許可が切れています。設定の「フォルダを使う」を押してください。";
    return "保存先が選ばれていません。未設定の場合は会話後に記録をダウンロードしてください。";
  }
  function showSaveHint() {
    const problem = saveProblem();
    ui.saveHint.textContent = problem;
    $("storageAlert").classList.toggle("hidden", !problem);
    const destinations = [];
    if (val("saveLocal") && rootDir && rootOk) destinations.push("PC");
    if (isStoreEnabled() && val("saveR2")) destinations.push("R2");
    $("storageLabel").textContent = destinations.join(" + ") || "未選択";
    $("startDestination").textContent = destinations.join(" + ") || "未選択";
    if (window.showDirectoryPicker) showFolder();
  }

  // 選んだフォルダは IndexedDB に覚えておく（使うたびの許可は、ボタンを押したときに取り直す）
  function idb() {
    return new Promise((resolve, reject) => {
      const req = browser.indexedDB.open("tab-coach", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("handles");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => {
        req.onsuccess = () => req.result.close();
        reject(new Error("保存先の設定を開けません。"));
      };
    });
  }
  async function accessFolderHandle(dir) {
    const db = await idb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("handles", dir ? "readwrite" : "readonly");
        const handles = tx.objectStore("handles");
        const request = dir ? handles.put(dir, "root") : handles.get("root");
        tx.oncomplete = () => resolve(request?.result);
        tx.onabort = () => reject(tx.error ?? new Error("保存先の記憶が中断されました。"));
      });
    } finally { db.close?.(); }
  }
  function showFolder() {
    if (!rootDir) { ui.folderName.textContent = restoreDelayed ? "前回の保存先が応答しません。選び直してください。" : "まだ選んでいません"; ui.pickFolder.textContent = "フォルダを選ぶ"; return; }
    ui.folderName.textContent = rootOk ? `「${rootDir.name}」${val("saveLocal") ? "に保存します" : "（PC保存オフ）"}` : `「${rootDir.name}」（使うには「フォルダを使う」を押してください）`;
    ui.pickFolder.textContent = rootOk ? "フォルダを選び直す" : "フォルダを使う";
  }
  async function restoreFolder() {
    const id = ++selection;
    try {
      // 起動時の自動復元でディスクを待ち続けない。期限後は選択状態を変更しない。
      const {dir,granted} = await bounded(setTimeout, (async () => {
        const dir = await accessFolderHandle();
        const granted = !!dir && await dir.queryPermission({ mode: "readwrite" }) === "granted";
        return {dir,granted};
      })(), 4000);
      if (id !== selection) return;
      rootDir = dir ?? null;
      rootOk = granted;
      remembered = true;
    } catch (e) {
      if (id !== selection) return;
      log("restoreFolder");
      restoreDelayed = !!e.localTimeout;
      rootDir = null;
      rootOk = false;
    }
    showSaveHint();
  }
  ui.pickFolder.onclick = async () => {
    const id = ++selection;
    try {
      let dir;
      if (rootDir && !rootOk) {
        const granted = await rootDir.requestPermission({ mode: "readwrite" });
        if (id !== selection) return;
        if (granted === "granted") dir = rootDir;
      }
      if (!dir) dir = await window.showDirectoryPicker({ id: "tab-coach", mode: "readwrite", startIn: "documents" });
      if (id !== selection) return;
      rootDir = dir;
      restoreDelayed = false;
      rootOk = true;
      remembered = false;
      S.saveLocal.checked = true;
      saveSettings();
      showSaveHint();
      // 選択を記憶できない場合も、このページでは取得済みのハンドルを使える。
      try {
        await accessFolderHandle(dir);
        if (id !== selection) return;
        remembered = true;
        saveSettings();
      }
      catch {
        log("rememberFolder");
        if (id === selection) ui.status.textContent = "このページでは選んだフォルダを使えます。保存先を記憶できなかったので、次回は選び直してください。";
      }
    } catch (e) {
      if (id === selection && e?.name !== "AbortError") ui.status.textContent = "フォルダを使えませんでした：" + e.message;
    }
  };
  async function getSessionDir(session) {
    if (!session.root) return null;
    const granted = (await session.root.queryPermission({ mode: "readwrite" })) === "granted";
    if (session.root === rootDir && session === getSession()) {
      rootOk = granted;
      showSaveHint();
    }
    if (!granted) throw new DOMException("保存先フォルダの書き込み許可を確認してください。","NotAllowedError");
    session.dir ??= await session.root.getDirectoryHandle(session.name, { create: true });
    return session.dir;
  }

  async function writeLocalText(session, name, text) {
    return writeText(setTimeout, getSessionDir, session, name, text);
  }

  return {
    get remembered() { return remembered; },
    get selectedRoot() { return val("saveLocal") ? rootDir : null; },
    download, downloadText, saveProblem, showSaveHint, restoreFolder, getSessionDir, writeLocalText
  };
}
