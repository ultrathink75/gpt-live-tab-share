import { snapshot, filePath, storeHeaders, READ_TIMEOUT_MS } from "./history-reader.mjs";

// PC と R2 の版を照合して書き込む。競合情報は記録ごとに保持し、表示は呼び出し元に任せる。
export function createHistoryWriter({window,api,timed,onConflictChange}) {
  async function latest(item,name) {
    try { return await snapshot(await item.dir.getFileHandle(name)); }
    catch (e) { if (e.name === "NotFoundError") return null; throw e; }
  }
  function remember(item,name,version) {
    item.baselines.set(name,version);
    if (version) item.files.set(name,item.cloud ? version.file : version.handle);
    else item.files.delete(name);
    item.conflicts.delete(name);
    onConflictChange(item,name);
  }
  function checkVersion(item,name,expected,actual) {
    if (expected?.time === actual?.time && expected?.size === actual?.size && expected?.hash === actual?.hash) return;
    item.conflicts.set(name,actual);
    onConflictChange(item,name);
    throw new Error(name + " がPCで変更されたため上書きしませんでした。内容を比較してください。");
  }
  async function writeLocal(item,name,text,expected) {
    const actual = await latest(item,name);
    checkVersion(item,name,expected,actual);
    const before = actual ?? await snapshot(await item.dir.getFileHandle(name,{create:true}));
    if (!actual && before.size) checkVersion(item,name,null,before);
    const writer = await before.handle.createWritable({mode:"exclusive"});
    try {
      await writer.write(text);
      checkVersion(item,name,before,await latest(item,name));
      await writer.close();
    } catch (error) { await writer.abort().catch(() => {}); throw error; }
    const saved = await latest(item,name);
    if (saved?.text !== text) {
      checkVersion(item,name,before,saved);
      throw new Error("PC の保存結果を確認できません。");
    }
    remember(item,name,saved);
  }

  // 保存結果の再照合では、本文とその版を同じ応答で取得する。自動では再送しない。
  async function verifyRemote(item,name,text,version,error) {
    let actual;
    try {
      actual = await timed(filePath(item,name), {headers:storeHeaders(item.prefix),cache:"no-store"}, READ_TIMEOUT_MS, async res => {
        const etag = res.headers.get("X-File-Version");
        if (res.status !== 200 || !etag || res.headers.get("content-type")?.includes("text/html")) return null;
        const bytes = await res.arrayBuffer();
        const value = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
        return {text:value,file:{name:item.name+"/"+name,etag,size:bytes.byteLength}};
      });
    } catch { /* 再照合の失敗でも下書きと元のエラーを残す */ }
    if (actual?.text === text) {
      remember(item,name,actual);
      return;
    }
    const changed = actual && actual.file.etag !== version;
    item.conflicts.set(name,changed ? actual : null);
    onConflictChange(item,name);
    if (changed) throw new Error(name+" がR2で更新されています。内容を比較してください。");
    throw error;
  }

  async function writeRemote(item,name,text,expected) {
    const path = item.name + "/" + name;
    const version = expected ? expected.file.etag : "new";
    if (!version || (!expected && item.files.has(name))) throw new Error("保存前の版を確認できません。履歴を開き直してください。");
    let result;
    try {
      result = await api("/api/store/put?name=" + encodeURIComponent(path), {
        method:"POST", headers:{...storeHeaders(item.prefix),"X-File-Version":version}, body:text
      });
    } catch (error) {
      const conflict = error.status === 409 && error.code === "HISTORY_CHANGED";
      if (!conflict && error.status >= 400 && error.status < 500 && error.status !== 408) {
        if (error.status === 409) {
          item.conflicts.set(name,null);
          onConflictChange(item,name);
        }
        throw error;
      }
      return verifyRemote(item,name,text,version,error);
    }
    if (!result.ok || !result.etag || result.key !== item.prefix + path || result.size !== new Blob([text]).size)
      return verifyRemote(item,name,text,version,new Error("R2 の保存結果を確認できません。"));
    remember(item,name,{text,file:{name:path,size:result.size,etag:result.etag}});
  }

  async function write(item, name, text, expected = item.baselines.get(name)) {
    // 中身を確かめられなかったファイルを、空の内容から作り直して消さない
    if (item.failed.includes(name)) throw new Error(name + " を読み込めていないため、上書きしません。記録を開き直してください。");
    if (item.cloud) return writeRemote(item,name,text,expected);
    if (!item.dir) throw new Error("読み取り専用のため保存できません。フォルダ書き込みに対応したブラウザで開いてください。");
    const commit = () => writeLocal(item,name,text,expected);
    if (window.navigator.locks?.request) await window.navigator.locks.request("history/"+item.name+"/"+name,commit);
    else await commit();
  }

  return { write, remember };
}
