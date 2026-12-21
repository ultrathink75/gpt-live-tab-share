import type { Env } from "./env.ts";
import { RID, json, readBody, readJson, sameOrigin } from "./http.ts";

// Access 検証済みの利用者を受け取り、保存に関係しない経路は呼び出し元へ戻す。
export function storageRoute(request: Request, env: Env, url: URL, owner: string): Promise<Response> | null {
  const path = url.pathname;
  const changeHistory = ["/api/history/delete","/api/history/restore","/api/history/purge","/api/history/protect","/api/history/unprotect"].includes(path);
  if (path.startsWith("/api/store/") || path === "/api/history" || changeHistory || path === "/api/history/file") {
    return handleStorage(request, env, url, owner, changeHistory);
  }
  return null;
}

async function handleStorage(request: Request, env: Env, url: URL, owner: string, changeHistory: boolean) {
  const path = url.pathname;
  if (!env.STORE) return json(503, { error: "R2 が未設定です" });
  if (!owner) return json(403, { error: "Access の利用者IDが必要です" });
  const prefix = userPrefix(env, owner);
  if (changeHistory) {
    if (request.method !== "POST") return json(405, { error: "POST のみ" });
    if (!sameOrigin(request)) return json(403, { error: "このページからは使えません" });
    if (request.headers.get("X-Store-Prefix") !== encodeURIComponent(prefix)) {
      return json(409, { error: "保存先が変わりました。元の利用者でログインしてください。", code: "STORE_CHANGED" });
    }
    const read = await readJson(request, 256 * 1024);
    if (!read.ok) return read.res;
    const {folder, files, version, retention=0} = read.body ?? {};
    if (!Number.isInteger(retention) || retention<0 || retention>3650) return json(400,{error:"保護期間を確認してください。"});
    if (typeof folder !== "string" || !FOLDER.test(folder)) return json(400,{error:"記録名を確認してください。"});
    return coordinate(env, {action:"history", path, prefix, folder, files, version, retention});
  }
  if (path.startsWith("/api/history")) {
    if (request.method !== "GET") return json(405, { error: "GET のみ" });
    // 一覧と本文の取得中にログイン先が変わっても、別の利用者の版を混ぜない。
    const expected = request.headers.get("X-Store-Prefix");
    if (expected !== null && expected !== encodeURIComponent(prefix))
      return json(409, { error: "保存先が変わりました。元の利用者でログインしてください。", code: "STORE_CHANGED" });
    return historyFiles(env.STORE, prefix, url, request.headers.get("Range"));
  }
  if (request.method !== "POST" && request.method !== "PUT") return json(405, { error: "POST か PUT だけ受け付けます" });
  if (!sameOrigin(request)) return json(403, { error: "このページからは使えません" });
  if (request.headers.get("X-Store-Prefix") !== encodeURIComponent(prefix)) {
    return json(409, { error: "保存先が変わりました。元の利用者でログインしてください。", code: "STORE_CHANGED" });
  }
  return store(request, { ...env, STORE: env.STORE, STORE_PREFIX: prefix }, url);
}

// ---------------------------------------------------------------------------
// R2 への保存（自分のバケット）
//   POST /api/store/put?name=…            文字のファイル（文字起こし・日記・字幕）。本文をそのまま置く
//   POST /api/store/mpu-create?name=…     録画のマルチパート開始 → { uploadId }
//   PUT  /api/store/mpu-part?name=…&uploadId=…&part=N   録画の一部（8 MiB ずつ。最後だけ小さくてよい）
//   POST /api/store/mpu-complete?name=…&uploadId=…      { parts: [{partNumber, etag}] }
//   POST /api/store/mpu-abort?name=…&uploadId=…
// name は「セッションのフォルダ名/ファイル名」。キーは STORE_PREFIX（既定 live-tab-share/）の下に限る
// ---------------------------------------------------------------------------
const NAME = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}\/[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const TYPES: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  vtt: "text/vtt; charset=utf-8",
  json: "application/json; charset=utf-8",
  webm: "video/webm",
  mp4: "video/mp4",
};
const TEXT_MAX = 5 * 1024 * 1024;
const PART_MAX = 10 * 1024 * 1024;

export function storeKey(env: Pick<Env, "STORE_PREFIX">, name: string | null): string | null {
  if (!name || !NAME.test(name) || name.includes("..")) return null;
  const ext = name.split(".").pop() ?? "";
  if (!Object.hasOwn(TYPES, ext)) return null;
  let prefix = (env.STORE_PREFIX ?? "live-tab-share/").replace(/^\/+/, "");
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  return prefix + name;
}

async function store(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.STORE) return json(503, { error: "R2 が設定されていません（wrangler.jsonc の r2_buckets）" });
  const action = url.pathname.slice("/api/store/".length);
  const name = url.searchParams.get("name");
  const key = storeKey(env, name);
  if (!key) return json(400, { error: "ファイル名が正しくありません" });
  const uploadId = url.searchParams.get("uploadId") ?? "";
  try {
    if (action === "put" && request.method === "POST") {
      if (!/\.(md|txt|vtt|json)$/.test(key)) return json(400, { error: "文字のファイルだけ置けます" });
      const read = await readBody(request, TEXT_MAX);
      if (!read.ok) return read.res;
      return coordinate(env, { action, key, body:read.bytes, replay:request.headers.get("X-Retry-Save")==="1", version:request.headers.get("X-File-Version") });
    }
    if (!/\.(webm|mp4)$/.test(key)) return json(400, { error: "録画のファイルだけ分けて送れます" });
    if (action === "mpu-create" && request.method === "POST") return coordinate(env,{action,key});
    if (!uploadId) return json(400, { error: "uploadId がありません" });
    if (action === "mpu-complete" && request.method === "POST") {
      const read = await readJson(request, 1024 * 1024);
      if (!read.ok) return read.res;
      return coordinate(env, {action,key,uploadId,body:read.body});
    }
    const mpu = env.STORE.resumeMultipartUpload(key, uploadId);
    if (action === "mpu-part" && request.method === "PUT") {
      const part = Number(url.searchParams.get("part"));
      if (!Number.isInteger(part) || part < 1 || part > 10000) return json(400, { error: "part が正しくありません" });
      // 動画本体は Durable Object に渡さず、削除状態だけを同じキューで確認する。
      const gate = await coordinate(env,{action:"check-part",key});
      if (!gate.ok) return gate;
      const read = await readBody(request, PART_MAX);
      if (!read.ok) return read.res;
      const body = read.bytes;
      const up = await mpu.uploadPart(part, body);
      return json(200, { ok: true, key, size: body.byteLength, partNumber: up.partNumber, etag: up.etag });
    }
    if (action === "mpu-abort" && request.method === "POST") {
      await mpu.abort();
      return json(200, { ok: true, key });
    }
    return json(404, { error: "その操作はありません" });
  } catch {
    console.error({ event: "r2_store_failed" });
    return json(500, { error: "R2 に保存できませんでした" });
  }
}

type HistoryChange = {action:"history"; prefix:string; path:string; folder:string; files:unknown; version:unknown; retention?:number};
type Save = {action:"put"; key:string; body:Uint8Array; version:string|null; replay?:boolean}
  | {action:"check-part"; key:string}
  | {action:"mpu-create"; key:string}
  | {action:"mpu-complete"; key:string; uploadId:string; body:any};
export type Mutation = Save | HistoryChange;

async function coordinate(env:Env, operation:Mutation) {
  if (!env.FOLDERS) return json(503,{error:"保存先の排他制御が未設定です。FOLDERS を確認してください。"});
  const root = operation.action === "history" ? operation.prefix + operation.folder + "/"
    : operation.key.slice(0,operation.key.lastIndexOf("/") + 1);
  try {
    return await env.FOLDERS.getByName(root).mutate(operation);
  } catch {
    return json(503,{error:"R2 の変更結果を確認できません。一覧を開き直してください。"});
  }
}

// アプリが書いた標準形式だけを一覧に含める。復元した旧形式や追加情報は本文を優先する。
function projectMetadata(key:string, body:Uint8Array): Record<string,string> | undefined {
  if (!key.endsWith("/project.json") || body.byteLength > 512) return;
  try {
    const text = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(body);
    const project:unknown = JSON.parse(text)?.project;
    if (typeof project === "string" && project.length <= 64 && text === JSON.stringify({project}))
      return {projectV1:encodeURIComponent(text)};
  } catch { /* 一覧用に変換できなくても元のファイルは保存する */ }
}

function listedProject(obj:R2Object): string | undefined {
  const value = obj.customMetadata?.projectV1;
  if (!value || value.length > 1536 || !obj.key.endsWith("/project.json")) return;
  try {
    const text = decodeURIComponent(value);
    const project:unknown = JSON.parse(text)?.project;
    if (typeof project === "string" && project.length <= 64 && text === JSON.stringify({project}) &&
        new TextEncoder().encode(text).byteLength === obj.size) return project;
  } catch { /* 旧データと同じ読み方に戻す */ }
}

async function commitSave(bucket:R2Bucket, operation:Save) {
  const {action,key} = operation;
  const contentType = TYPES[key.split(".").pop() ?? ""];
  try {
    if (isTrashed(await bucket.head(markerKey(key)))) {
      return json(409, { code:"FOLDER_TRASHED", error:"この記録はごみ箱にあります。復元してから保存してください。" });
    }
    if (action === "check-part") return new Response(null,{status:204});
    if (action === "put") {
      const {body,version} = operation;
      if (version && !/^[a-zA-Z0-9_-]{1,128}$/.test(version)) return conflict();
      const editable = /\/(manual\.md|project\.json)$/.test(key);
      // 会話開始時の案件情報も新規作成に限定し、遅れた再送で編集結果を消さない。
      const onlyIf = version && version !== "new" ? { etagMatches: version }
        : editable || version === "new" ? { etagDoesNotMatch: "*" } : undefined;
      const saved = await bucket.put(key, body, { httpMetadata: { contentType }, customMetadata:projectMetadata(key,body), onlyIf });
      // 初回の応答だけを失った作成要求。既存の編集版は変更しない。
      if (!saved && ((!version && key.endsWith("/project.json")) || (version==="new" && operation.replay))) {
        const current=await bucket.get(key);
        if (current && current.size===body.byteLength) {
          const bytes=new Uint8Array(await current.arrayBuffer());
          if (bytes.length===body.length && bytes.every((b,i)=>b===body[i]))
            return json(200,{ok:true,key,size:current.size,etag:current.etag});
        } else if (current) await current.body.cancel();
      }
      if (!saved) return conflict();
      return json(200, { ok: true, key, size: body.byteLength, etag:saved.etag });
    }
    if (action === "mpu-create") {
      const recordingId = crypto.randomUUID();
      const mpu = await bucket.createMultipartUpload(key, {
        httpMetadata: { contentType }, customMetadata: { recordingId },
      });
      return json(200, { ok: true, key, uploadId: mpu.uploadId, recordingId });
    }
    const mpu = bucket.resumeMultipartUpload(key, operation.uploadId);
    const body = operation.body;
    const { recordingId, size } = body ?? {};
    if (typeof recordingId !== "string" || !RID.test(recordingId) || !Number.isSafeInteger(size) || size < 1)
      return json(400, { error: "録画の識別子とサイズを確認してください" });
    const parts = (Array.isArray(body?.parts) ? body.parts : [])
      .filter((p: any) => Number.isInteger(p?.partNumber) && typeof p?.etag === "string")
      .map((p: any) => ({ partNumber: p.partNumber, etag: p.etag }));
    if (!parts.length) return json(400, { error: "parts がありません" });
    if (body.newOnly===true) {
      const current=await bucket.head(key);
      if (current) return current.size===size && current.customMetadata?.recordingId===recordingId
        ? json(200,{ok:true,key,size,recordingId}) : conflict();
    }
    let obj: R2Object;
    try {
      obj = await mpu.complete(parts);
    } catch (e) {
      // 応答だけ失った場合、以前の録画とサイズが同じでも識別子まで照合する。
      const done = await bucket.head(key);
      if (!done) throw e;
      obj = done;
    }
    if (!obj.customMetadata?.recordingId) obj = await bucket.head(key) ?? obj;
    if (obj.size !== size || obj.customMetadata?.recordingId !== recordingId)
      return json(409, { error: "保存された録画の識別子またはサイズが一致しません。" });
    return json(200, { ok: true, key, size: obj.size, recordingId });
  } catch {
    console.error({ event: "r2_store_failed" });
    return json(500, { error: "R2 に保存できませんでした" });
  }
}

export function userPrefix(env: Env, owner: string) {
  const root = (env.STORE_PREFIX ?? "live-tab-share").replace(/^\/+|\/+$/g, "");
  return (root ? root + "/" : "") + "users/" + owner + "/";
}

export async function historyFiles(bucket: R2Bucket, prefix: string, url: URL, range: string | null) {
  if (url.pathname === "/api/history") {
    const folder = url.searchParams.get("folder");
    if (folder && !FOLDER.test(folder)) return json(400, { error: "記録名を確認してください" });
    const cursor = url.searchParams.get("cursor") || undefined;
    const period=url.searchParams.get("period") || "";
    if (period && !/^\d{4}(?:(?:0[1-9]|1[012]))?$/.test(period)) return json(400,{error:"年月を確認してください。"});
    const page = await bucket.list({ prefix: folder ? prefix + folder + "/" : prefix+period, cursor, limit: 500, include:["customMetadata"] });
    const trash = url.searchParams.get("trash") === "1";
    const projects = !trash && url.searchParams.get("projects") === "1";
    const files = [], states = [];
    // .history は通常のファイル名より前に並ぶ。ページ途中で分割された先頭フォルダだけ別途確認する。
    const markers = new Map<string,R2Object>();
    for (const obj of page.objects) if (obj.key.endsWith("/.history")) markers.set(obj.key,obj);
    if (cursor && page.objects.length) {
      const first = markerKey(page.objects[0].key);
      if (!markers.has(first)) {
        const marker = await bucket.head(first);
        if (marker) markers.set(first,marker);
      }
    }
    for (const obj of page.objects) {
      const name = obj.key.slice(prefix.length);
      const marker = markers.get(markerKey(obj.key));
      if (isTrashed(marker) !== trash) continue;
      if (obj === marker) {
        states.push({folder:name.split("/")[0], version:obj.etag, changed:obj.uploaded.getTime(), ...(obj.customMetadata?.until ? {until:Number(obj.customMetadata.until)} : {}), ...(obj.customMetadata?.protected==="1" ? {protected:true} : {})});
      } else if (storeKey({STORE_PREFIX:prefix},name)) {
        files.push({ name, size:obj.size, etag:obj.etag, project:projects ? listedProject(obj) : undefined });
      }
    }
    return json(200, { files, states, cursor: page.truncated ? page.cursor : null });
  }
  const key = storeKey({ STORE_PREFIX: prefix }, url.searchParams.get("name"));
  if (!key) return json(400, { error: "ファイル名を確認してください" });
  if (isTrashed(await bucket.head(markerKey(key)))) return json(404, {error:"この記録はごみ箱にあります。"});
  const version = url.searchParams.get("version");
  const headers = new Headers({
    "Content-Type": TYPES[key.split(".").pop()!],
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes", "Content-Security-Policy": "default-src 'none'; sandbox",
  });
  // 全文は条件付き GET だけで版とサイズも取得する。動画の範囲指定時だけ先にサイズを調べる。
  if (!range) {
    const file = await bucket.get(key, version === null ? {} : {onlyIf:{etagMatches:version}});
    if (!file) return json(404, {error:"記録が見つかりません"});
    if (!("body" in file)) return conflict();
    headers.set("X-File-Version", file.etag);
    headers.set("Content-Length", String(file.size));
    return new Response(file.body, {headers});
  }
  const meta = await bucket.head(key);
  if (!meta) return json(404, {error:"記録が見つかりません"});
  if (version !== null && version !== meta.etag) return conflict();
  const size = meta.size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  const offset = m?.[1] ? Number(m[1]) : Math.max(0, size - Number(m?.[2]));
  const end = m?.[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  const length = end - offset + 1;
  if (!m || !Number.isSafeInteger(offset) || offset >= size || length <= 0) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  }
  const file = await bucket.get(key, {onlyIf:{etagMatches:meta.etag},range:{offset,length}});
  if (!file || !("body" in file)) return conflict();
  headers.set("Content-Range", "bytes "+offset+"-"+end+"/"+size);
  headers.set("X-File-Version", meta.etag);
  headers.set("Content-Length", String(length));
  return new Response(file.body, {status:206,headers});
}

// 内部キーは storeKey が受け付けない名前にし、通常の保存・取得から分離する。
const FOLDER = /^\d{8}-\d{6}(?:-[a-f0-9-]{36})?$/i;
const markerKey = (key:string) => key.slice(0,key.lastIndexOf("/") + 1) + ".history";
const isTrashed = (marker?: R2Object | null) => !!marker && marker.customMetadata?.state !== "active";
const conflict = () => json(409, {code:"HISTORY_CHANGED",error:"別の操作で記録が更新されました。変更内容を手元に控え、R2 を開き直してください。"});

async function matchesFolder(bucket:R2Bucket, root:string, versions:Map<string,string>) {
  let cursor: string | undefined;
  let count = 0;
  do {
    const page = await bucket.list({prefix:root, cursor, limit:500});
    for (const obj of page.objects) {
      if (obj.key === root + ".history") continue;
      if (versions.get(obj.key) !== obj.etag) return false;
      count++;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return count === versions.size;
}

// R2 の await 中も別の RPC が届くため、アラームも同じ順番待ちに入れる。
export class FolderQueue {
  private tail = Promise.resolve();
  private bucket: R2Bucket;
  private storage: DurableObjectStorage;
  constructor(bucket:R2Bucket, storage:DurableObjectStorage) {
    this.bucket = bucket;
    this.storage = storage;
  }
  private enqueue<T>(job:()=>Promise<T>) {
    const result = this.tail.then(job);
    this.tail = result.then(()=>{},()=>{});
    return result;
  }
  alarm() {
    return this.enqueue(async () => { await recover(this.bucket,this.storage); });
  }
  mutate(operation:Mutation) {
    return this.enqueue(async () => {
      if (await recover(this.bucket,this.storage))
        return json(409,{code:"FOLDER_PURGED",error:"完全削除された記録には保存できません。"});
      return operation.action === "history" ? changeFolder(this.bucket,this.storage,operation)
        : commitSave(this.bucket,operation);
    });
  }
}

// 削除途中で停止した場合、残ったファイルを自動で消さない。空なら再送による復活を防ぐ。
async function recover(bucket:R2Bucket, storage:DurableObjectStorage) {
  const pending = await storage.get<string>("purge");
  if (!pending || pending === "done") return pending === "done";
  const key = pending + ".history";
  const marker = await bucket.head(key);
  if (marker?.customMetadata?.state === "purging") {
    const page = await bucket.list({prefix:pending,limit:2});
    if (!page.truncated && page.objects.every(obj=>obj.key === key)) {
      await bucket.delete(key);
    } else {
      const restored = await bucket.put(key,crypto.randomUUID(),{
        customMetadata:{state:"trash"},onlyIf:{etagMatches:marker.etag}
      });
      if (!restored) throw new Error("purge state changed");
      await storage.delete("purge");
      return false;
    }
  } else if (marker) {
    await storage.delete("purge");
    return false;
  }
  await storage.put("purge","done");
  return true;
}

async function changeFolder(bucket:R2Bucket, storage:DurableObjectStorage, operation:HistoryChange) {
  const {prefix,path,folder,files,version} = operation;
  const restore = path === "/api/history/restore", purge = path === "/api/history/purge";
  const root = prefix + folder + "/", key = root + ".history";
  const versions = new Map<string,string>();
  if (!restore) {
    if (!Array.isArray(files) || !files.length) return json(400,{error:"ファイルを確認してください。"});
    for (const file of files) {
      const target = typeof file?.name === "string" && storeKey({STORE_PREFIX:prefix},folder + "/" + file.name);
      if (!target || typeof file.etag !== "string" || !file.etag || versions.has(target))
        return json(400,{error:"ファイル名と版を確認してください。"});
      versions.set(target,file.etag);
    }
  }
  const marker = await bucket.head(key);
  if ((marker?.etag ?? null) !== version || isTrashed(marker) !== (restore || purge)) return conflict();
  const protect=path==="/api/history/protect", unlock=path==="/api/history/unprotect";
  if (protect || unlock) {
    if (!await matchesFolder(bucket,root,versions)) return conflict();
    const updated=await bucket.put(key,crypto.randomUUID(),{
      customMetadata:{state:"active",protected:protect?"1":"0"},
      onlyIf:marker ? {etagMatches:marker.etag} : {etagDoesNotMatch:"*"}
    });
    return updated ? json(200,{ok:true,count:versions.size,version:updated.etag}) : conflict();
  }
  if (purge && Number(marker?.customMetadata?.until)>Date.now()) return json(409,{error:"ごみ箱の保護期間中です。"});
  if (marker?.customMetadata?.protected==="1") return json(409,{error:"削除保護を解除してください。"});
  if (marker?.customMetadata?.state === "purging" && Date.now() - marker.uploaded.getTime() < 10 * 60_000)
    return json(409,{error:"完全削除の処理中です。しばらく待ってからごみ箱を開き直してください。"});
  if (!restore && !await matchesFolder(bucket,root,versions)) return conflict();
  // 操作ごとに固有の本文を使い、復元→再削除しても古い確認画面の版が一致しないようにする。
  const setState = (state:string, etag?:string) => bucket.put(key,crypto.randomUUID(),{
    customMetadata:state==="trash" && operation.retention
      ? {state,until:String(Date.now()+operation.retention*86400000)} : {state}, onlyIf:etag ? {etagMatches:etag} : {etagDoesNotMatch:"*"}
  });
  if (purge) {
    await storage.setAlarm(Date.now() + 60_000);
    await storage.put("purge",root);
  }
  const changed = await setState(restore ? "active" : purge ? "purging" : "trash", marker?.etag);
  if (!changed) return conflict();
  if (!purge && !restore && !await matchesFolder(bucket,root,versions)) {
    await setState("active",changed.etag);
    return conflict();
  }
  if (purge) {
    try {
      if (!await matchesFolder(bucket,root,versions)) {
        await setState("trash",changed.etag);
        return conflict();
      }
      const keys = [...versions.keys()];
      for (let i=0; i<keys.length; i+=1000) await bucket.delete(keys.slice(i,i+1000));
      await bucket.delete(key);
      await storage.put("purge","done");
    } catch {
      await recover(bucket,storage);
      return json(503,{error:"完全削除を完了できませんでした。ごみ箱を開き直し、残ったファイルを確認してください。"});
    }
  }
  return json(200,{ok:true, count:versions.size});
}
