// 一覧、本文の読み込みと版の照合。キャッシュは画面ごとに分離する。
export const READ_TIMEOUT_MS = 60000;
const folderName = /^\d{8}-\d{6}(?:-[a-f0-9-]{36})?$/i;
const validFile = /^(?:(?:transcript|diary|manual)\.md|project\.json|recording-\d+\.(?:mp4|webm|vtt))$/;
export const filePath = (item,name) => "/api/history/file?name=" + encodeURIComponent(item.name + "/" + name);
const fileUrl = (item,name) => filePath(item,name) + "&version=" + encodeURIComponent(item.files.get(name).etag);
export const storeHeaders = prefix => ({ "X-Store-Prefix":encodeURIComponent(prefix) });

// 同じサイズ・更新日時でも内容が変わるため、読み込んだバイト列の指紋も比較する。
export async function snapshot(handle) {
  const file = await handle.getFile();
  const bytes = await file.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).join(".");
  return { handle, text:new TextDecoder().decode(bytes), size:file.size, time:file.lastModified, hash };
}

async function localFolders(root) {
  const found = [];
  async function scan(dir) {
    const files = new Map();
    for await (const handle of dir.values()) {
      if (handle.kind === "file" && validFile.test(handle.name)) files.set(handle.name, handle);
    }
    if (files.size) found.push({ name: dir.name, dir, files });
  }
  async function scanChild(dir) {
    try { await scan(dir); }
    catch (error) { found.push({ name: dir.name, dir, files: new Map(), error }); }
  }
  if (folderName.test(root.name)) await scan(root);
  else {
    const downloads = new Map();
    for await (const child of root.values()) {
      if (child.kind === "directory" && folderName.test(child.name)) await scanChild(child);
      // 保存先なしで個別ダウンロードしたファイルも本人が選んだフォルダ内でまとめる。
      const match = child.name.match(/^(\d{8}-\d{6}(?:-[a-f0-9-]{36})?)-(.+)$/i);
      if (child.kind === "file" && match && validFile.test(match[2])) {
        const [, name, file] = match;
        if (!downloads.has(name)) downloads.set(name, {name,downloadRoot:root,files:new Map(),dir:{
          getFileHandle:(base,opts) => root.getFileHandle(name + "-" + base,opts),
        }});
        downloads.get(name).files.set(file, child);
      }
    }
    found.push(...downloads.values());
  }
  return found;
}

export async function pool(list, job, size = 4) {
  let index=0;
  await Promise.all(Array.from({ length: Math.min(list.length,size) }, async () => {
    while (index<list.length) await job(list[index++]);
  }));
}

export function createHistoryReader({api,timed,checkLibraryOwner}) {
  // このタブ内だけに保持する。版が取れない本文は再利用しない。
  const bodyCache=new Map();
  let cacheChars=0;
  function cacheText(key,text) {
    if (!key || text.length>2000000 || bodyCache.has(key)) return;
    while (bodyCache.size>=1500 || cacheChars+text.length>8000000) {
      const oldest=bodyCache.keys().next().value;
      cacheChars-=bodyCache.get(oldest).length;
      bodyCache.delete(oldest);
    }
    bodyCache.set(key,text);
    cacheChars+=text.length;
  }
  async function read(item, name, signal) {
    signal?.throwIfAborted();
    const file = item.files.get(name);
    if (!file) return "";
    if (!item.cloud) {
      if (!item.dir || !["manual.md","project.json","diary.md"].includes(name)) return (await file.getFile()).text();
      const version = await snapshot(file);
      signal?.throwIfAborted();
      item.baselines.set(name,version);
      return version.text;
    }
    const key=file.etag && item.owner && JSON.stringify([item.owner,item.prefix,item.name,name,file.etag]);
    if (key && bodyCache.has(key)) {
      const text=bodyCache.get(key);
      if (["manual.md","project.json","diary.md"].includes(name)) item.baselines.set(name,{text,file});
      return text;
    }
    if (name === "project.json") item.projectRequested = true;
    // 1件の返事が来ないだけで、一覧の全体を待たせ続けない
    return timed(fileUrl(item,name), {signal,headers:storeHeaders(item.prefix)}, READ_TIMEOUT_MS, async res => {
      if (res.status === 409) throw new Error("別の操作で記録が更新されました。R2 を開き直してください。");
      if (!res.ok || res.headers.get("content-type")?.includes("text/html")) throw new Error("記録を読み込めません。ログインを確認してください。");
      const text = await res.text();
      signal?.throwIfAborted();
      cacheText(key,text);
      if (["manual.md","project.json","diary.md"].includes(name)) item.baselines.set(name,{text,file});
      return text;
    });
  }

  function clearBodyCache() {
    bodyCache.clear();
    cacheChars=0;
  }

  async function remoteFolders(folder = "", trash = false, browse, {signal,onPage} = {}) {
    const config = await api("/api/config",{cache:"no-store",signal});
    signal?.throwIfAborted();
    checkLibraryOwner(config.userId);
    if (!config.store) throw new Error("R2 が未設定、または利用者IDを確認できません。");
    if (browse?.prefix && (browse.prefix!==config.storePrefix || browse.owner!==config.userId)) throw new Error("保存先が変わりました。R2 を開き直してください。");
    // 追加分を確定するまでは、再試行用の境界フォルダを変更しない。
    const map=new Map(browse?.tail?.map(([key,item])=>[key,{...item,files:new Map(item.files)}]));
    const states=new Map(browse?.states);
    let filesRead=0;
    let cursor=browse?.cursor;
    const period=browse?.period || "";
    do {
      const page = await api("/api/history?cursor=" + encodeURIComponent(cursor || "") + (browse ? "&projects=1" : "") + (folder ? "&folder=" + encodeURIComponent(folder) : "") + (trash ? "&trash=1" : "")+(period?"&period="+encodeURIComponent(period):""), {headers:storeHeaders(config.storePrefix),signal});
      signal?.throwIfAborted();
      filesRead+=page.files.length;
      onPage?.(filesRead);
      for (const state of page.states ?? []) {
        const earlier = states.get(state.folder);
        if (earlier && earlier.version !== state.version) throw new Error("読み込み中に記録が更新されました。再読み込みしてください。");
        states.set(state.folder,state);
      }
      for (const file of page.files) {
        const [name, base] = file.name.split("/");
        if (!folderName.test(name) || !validFile.test(base)) continue;
        if (!map.has(name)) map.set(name, { name, files: new Map(), cloud: true, prefix: config.storePrefix, owner:config.userId });
        map.get(name).files.set(base, file);
      }
      cursor = page.cursor;
      if (cursor && browse?.paged) break;
    } while (cursor);
    if (trash && [...map.keys()].some(name => !states.has(name))) throw new Error("ごみ箱の状態が変わりました。読み込み直してください。");
    // ページ境界の最後の会話は、全ファイルが揃うまで一覧に出さない。
    const last=cursor ? [...map.keys()].at(-1) : null;
    const tail=last ? [[last,map.get(last)]] : [];
    if (last) map.delete(last);
    const list=[...map.values()].map(item => ({...item,version:states.get(item.name)?.version ?? null,
      protected:!!states.get(item.name)?.protected,until:states.get(item.name)?.until,changed:states.get(item.name)?.changed}));
    list.allCloud=!!browse && !cursor && !period;
    if (cursor) list.next={period,paged:true,cursor,tail,states,prefix:config.storePrefix,owner:config.userId};
    return list;
  }

  // 読めないファイルがあっても、その記録に印を付けて残りを表示する
  async function readText(item, name, signal) {
    if (item.failed.includes(name)) return "";
    try { return await read(item, name, signal); }
    catch (e) { signal?.throwIfAborted(); item.failed.push(name); item.error ??= e; return ""; }
  }
  function readProject(item, signal) {
    signal?.throwIfAborted();
    return item.projectJob ??= (async () => {
      const file = item.files.get("project.json");
      if (!file || item.failed.includes("project.json")) return;
      // 一覧には標準形式の案件名だけが付く。編集時は同じ一覧で得た ETag を必ず使う。
      if (item.cloud && file.etag && typeof file.project === "string" && file.project.length <= 64) {
        const text = JSON.stringify({project:file.project});
        if (new TextEncoder().encode(text).length === file.size) {
          item.baselines.set("project.json",{file,text});
          item.project = file.project;
          item.tagged = true;
          return;
        }
      }
      const text = await readText(item, "project.json", signal);
      if (item.failed.includes("project.json")) return;
      try {
        const tag = JSON.parse(text).project;
        if (typeof tag !== "string") throw new Error("案件名が不正です。");
        item.project = tag;
        item.tagged = true;
      } catch {
        item.failed.push("project.json");
        item.error ??= new Error("project.json の形式が不正です。上書きせずに保護しています。");
      }
    })();
  }
  // 記録の本文を読む。同じ記録は一度だけ
  async function ensure(item, signal) {
    signal?.throwIfAborted();
    if (item.ready) return;
    if (item.textJob) {
      try { return await item.textJob; }
      catch (e) {
        // 一覧で選択した記録は、先行する検索が中止されても読み直す。
        if (e.name !== "AbortError" || signal?.aborted) throw e;
        return ensure(item,signal);
      }
    }
    item.textJob = (async () => {
      const [diary, transcript, manual] = await Promise.all([...["diary.md","transcript.md","manual.md"].map(name => readText(item,name,signal)),readProject(item)]);
      signal?.throwIfAborted();
      Object.assign(item, { diary, transcript, manual, savedManual: manual, ready: true,
        title: transcript.match(/^- サイト(?:・アプリ)?：(.*)$/m)?.[1] || diary.match(/^# (.+)$/m)?.[1] || "作業記録" });
      if (!item.tagged) item.project = transcript.match(/^- 案件：(.*)$/m)?.[1] || "";
    })();
    try { await item.textJob; }
    finally { item.textJob = null; }
  }

  return {
    folderName, validFile, fileUrl, storeHeaders, READ_TIMEOUT_MS,
    localFolders, pool, read, readProject, ensure, remoteFolders, clearBodyCache
  };
}
