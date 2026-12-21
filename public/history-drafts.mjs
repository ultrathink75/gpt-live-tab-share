// 履歴の入力欄だけを保存する。録画の送信待ちとは別のデータベースを使う。
export function draftStore(indexedDB) {
  let connection;
  function open() {
    return connection ??= new Promise((resolve,reject) => {
      const request = indexedDB.open("tab-coach-history-drafts",1);
      request.onupgradeneeded = () => {
        const drafts = request.result.createObjectStore("drafts",{keyPath:"id"});
        drafts.createIndex("scope","scope");
        drafts.createIndex("owner","owner");
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("端末の保存先を開けません。"));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); connection = null; };
        resolve(db);
      };
    }).catch(error => { connection = null; throw error; });
  }
  async function transaction(mode,run) {
    const db = await open();
    return new Promise((resolve,reject) => {
      const tx = db.transaction("drafts",mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error("端末の下書きが更新されました。再確認してください。"));
      run(tx.objectStore("drafts"),value => { result = value; });
    });
  }
  return {
    async overview(owner) {
      return transaction("readonly",(store,done) => {
        const rows = [];
        const request = store.index("owner").openCursor(owner);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return done(rows);
          const {id,token} = cursor.value;
          rows.push({id,token});
          cursor.continue();
        };
      });
    },
    async clear(owner,rows) {
      return transaction("readwrite",store => {
        for (const {id,token} of rows) {
          const request = store.get(id);
          request.onsuccess = () => {
            if (request.result?.owner !== owner || request.result?.token !== token) return store.transaction.abort();
            store.delete(id);
          };
        }
      });
    },
    async list(scope,dir) {
      const rows = await transaction("readonly",(store,done) => {
        const request = store.index("scope").getAll(scope);
        request.onsuccess = () => done(request.result);
      });
      const matches = [];
      for (const row of rows) {
        if (dir) {
          // PCでは同じ名前のフォルダが別の場所にも存在しうる。
          if (!row.dir || !await dir.isSameEntry(row.dir)) continue;
        } else if (row.dir) continue;
        matches.push(row);
      }
      return matches.sort((a,b)=>b.time-a.time);
    },
    // タブごとに別の ID。復元・削除では比較画面を開いた後の更新も照合する。
    async replace(previous,next,own=false) {
      return transaction("readwrite",store => {
        if (!previous) { store.add(next); return; }
        const request = store.get(previous.id);
        request.onsuccess = () => {
          const live = request.result;
          // 別タブが復元・削除した後に新たな入力があれば、自タブ分を再作成する。
          if (!live && own) {
            if (next) store.add(next);
            return;
          }
          if (!live || live.token !== previous.token || live.scope !== previous.scope) {
            store.transaction.abort();
            return;
          }
          store.delete(previous.id);
          if (next) store.add(next);
        };
      });
    }
  };
}

const baseline = (item,name) => {
  const base = item.baselines.get(name);
  return base?.file?.etag ?? base?.hash ?? null;
};
const manualDirty = item => item.manual !== item.savedManual;
const projectDirty = item => item.projectDraft != null && item.projectDraft.trim() !== item.project;
const edited = item => manualDirty(item) || projectDirty(item);
const unavailable = "下書きを利用できません。ログイン、端末の保存設定、フォルダの選択方法を確認してください。";
const failure = "端末の下書きを更新できません。履歴に保存するか、編集内容を手元に控えてください。";

export function historyDrafts({window,document,config,current,locked,button,confirm}) {
  const $ = id => document.getElementById(id);
  const toggle = $("keepDrafts"), list = $("draftList"), status = $("draftStatus");
  let store, generation = 0;
  function message(item,text) {
    item.draftMessage = text;
    if (current() === item && toggle.checked) status.textContent = text;
  }
  function make(item) {
    const row = {id:item.draftId,owner:item.draftOwner,scope:item.scope,token:crypto.randomUUID(),time:Date.now(),dir:item.draftDir};
    if (manualDirty(item)) Object.assign(row,{manual:item.manual,manualBase:baseline(item,"manual.md")});
    if (projectDirty(item)) Object.assign(row,{project:item.projectDraft,projectBase:baseline(item,"project.json")});
    return row;
  }
  function queue(item,action) {
    item.draftJob = (item.draftJob ?? Promise.resolve()).then(action).catch(() => {
      message(item,failure);
    });
    return item.draftJob;
  }
  function flush(item) {
    if (!item?.scope || !item.draftPending) return item?.draftJob;
    clearTimeout(item.draftTimer);
    clearTimeout(item.draftDeadline);
    item.draftPending = false;
    const revision = item.draftRevision;
    const next = edited(item) ? make(item) : null;
    return queue(item,async () => {
      if (next || item.ownDraft) await store.replace(item.ownDraft,next,true);
      item.ownDraft = next;
      if (current() === item) list.querySelector("[data-own]")?.remove();
      if (revision === item.draftRevision) message(item,next ? "下書きを端末に保存しました。履歴には未保存です。" : "未保存のテキストはありません。");
    });
  }
  function changed(item,now=false) {
    if (!toggle.checked || !item.scope || !item.draftEnabled) return;
    // 続けて入力している間も定期的に確定し、最後のキー入力まで待ち続けない。
    if (!item.draftPending && !now) item.draftDeadline = setTimeout(()=>flush(item),2000);
    item.draftRevision = (item.draftRevision ?? 0) + 1;
    item.draftPending = true;
    message(item,"下書きを端末に保存中…");
    if (now) return flush(item);
    clearTimeout(item.draftTimer);
    item.draftTimer = setTimeout(()=>flush(item),350);
  }
  function draw(item,rows,ticket) {
    list.replaceChildren();
    for (const row of rows) {
      const own = row.id === item.draftId;
      const manual = typeof row.manual === "string", project = typeof row.project === "string";
      const different = (manual && row.manualBase !== baseline(item,"manual.md")) ||
        (project && row.projectBase !== baseline(item,"project.json"));
      const box = document.createElement("details");
      if (own) box.dataset.own = "true";
      const title = document.createElement("summary");
      title.textContent = (own ? "このタブの控え" : "復元できる下書き") + " ・ " +
        new Date(row.time).toLocaleString("ja-JP") + (different ? " ・ 元のファイルが変更されています" : "");
      const preview = document.createElement("pre");
      preview.textContent = [project ? "案件名　"+row.project : "",manual ? "手順書\n"+row.manual : ""].filter(Boolean).join("\n\n");
      const valid = () => ticket === generation && current() === item && !locked() && toggle.checked;
      const remove = button("端末の下書きを削除",async () => {
        if (!valid() || !confirm("この端末の下書きだけを削除しますか？")) return;
        try {
          await store.replace(row,null);
          if (own && item.ownDraft?.token === row.token) item.ownDraft = null;
          if (valid()) box.remove();
          message(item,"端末の下書きを削除しました。");
        } catch { message(item,"下書きが変わった可能性があります。一覧を更新してください。"); }
      });
      box.append(title,preview);
      if (!own && (manual || project)) box.append(button("入力欄に復元",async () => {
        if (!valid()) return;
        if (edited(item) || item.draftPending || item.ownDraft) {
          message(item,"編集中の案件名・本文を先に履歴に保存してください。");
          return;
        }
        if (!confirm((different ? "元のファイルが変更されています。\n" : "")+"表示した下書きを入力欄に戻しますか？履歴の保存は別途必要です。")) return;
        const copy = {...row,id:crypto.randomUUID(),token:crypto.randomUUID()};
        try {
          await store.replace(row,copy);
        } catch { message(item,"下書きが変わった可能性があります。一覧を更新してください。"); return; }
        if (!valid() || edited(item)) {
          // 待機中の入力を上書きせず、次回別の控えとして表示する。
          message(item,"選択または編集内容が変わりました。下書き一覧を更新してください。");
          return;
        }
        item.draftId = copy.id;
        item.ownDraft = copy;
        if (manual) { item.manual = $("manual").value = row.manual; $("manual").dispatchEvent(new window.Event("documentchange")); item.revision++; }
        if (project) item.projectDraft = $("project").value = row.project;
        box.remove();
        changed(item,true);
      }));
      box.append(remove);
      list.append(box);
    }
  }
  async function show(item) {
    const ticket = ++generation;
    list.replaceChildren();
    status.textContent = "";
    $("refreshDrafts").hidden = !toggle.checked;
    if (!toggle.checked || !item?.ready) return;
    item.draftEnabled = false;
    status.textContent = "下書きを確認中…";
    try {
      const dir = item.downloadRoot ?? item.dir;
      if (!item.cloud && !dir?.isSameEntry) throw new Error();
      store ??= draftStore(window.indexedDB);
      const identity = await config();
      if (ticket !== generation || current() !== item) return;
      if (!identity?.userId || (item.cloud && (!item.prefix || item.prefix !== identity.storePrefix))) throw new Error();
      const scope = JSON.stringify([identity.userId,item.cloud ? item.prefix : item.downloadRoot ? "downloads" : "pc",item.name]);
      if (item.scope && item.scope !== scope) throw new Error();
      item.scope = scope;
      item.draftOwner = identity.userId;
      item.draftEnabled = true;
      if (item.draftMessage === unavailable) item.draftMessage = "";
      item.draftDir = dir;
      item.draftId ??= crypto.randomUUID();
      const draft = item.ownDraft;
      if ((edited(item) || draft) && (
        draft?.manual !== (manualDirty(item) ? item.manual : undefined) ||
        draft?.project !== (projectDirty(item) ? item.projectDraft : undefined)
      )) await changed(item,true);
      else await flush(item);
      const rows = await store.list(scope,dir);
      if (ticket !== generation || current() !== item) return;
      draw(item,rows,ticket);
      status.textContent = item.draftMessage || "自動保存はオンです。";
    } catch {
      if (ticket === generation) {
        item.draftEnabled = false;
        message(item,unavailable);
      }
    }
  }
  $("clearDrafts").onclick = async () => {
    const action = $("clearDrafts"), notice = $("clearStatus");
    if (action.disabled || locked()) return;
    action.disabled = true;
    notice.textContent = "端末の下書きを確認中…";
    try {
      await flush(current());
      const {userId} = await config();
      if (!userId) throw new Error();
      store ??= draftStore(window.indexedDB);
      const rows = await store.overview(userId);
      if (!rows.length) { notice.textContent = "端末に下書きはありません。"; return; }
      if (!confirm("このブラウザーにあるご自身の下書き "+rows.length+" 件をすべて削除しますか？元に戻せません。PCとR2の履歴や入力欄は変更しません。")) {
        notice.textContent = "削除を取り消しました。";
        return;
      }
      await store.clear(userId,rows);
      const item = current();
      if (item?.draftOwner === userId) {
        ++generation;
        list.replaceChildren();
        if (rows.some(row=>row.token === item.ownDraft?.token)) item.ownDraft = null;
        message(item,"端末の控えを削除しました。入力欄の編集は残っています。");
      }
      notice.textContent = rows.length+" 件を削除しました。自動保存がオンの場合、次の編集で再び保存されます。";
    } catch { notice.textContent = "削除できませんでした。ログインと他のタブの更新を確認してください。"; }
    finally { action.disabled = false; }
  };
  toggle.onchange = () => {
    if (!toggle.checked) flush(current());
    return show(current());
  };
  $("refreshDrafts").onclick = () => show(current());
  window.addEventListener("pagehide",()=>flush(current()));
  document.addEventListener("visibilitychange",()=>{ if (document.hidden) flush(current()); });
  return {show,changed,flush};
}
