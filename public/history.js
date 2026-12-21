import { createHistoryWriter, createHistoryReader, createHistorySearch, searchIndex, historyBackup, library, quotaMessage, planDiary, diaryMarkdown, reportRange, parseVtt, excerpt, rank, manualHtml, historyDrafts } from "./history-core.mjs";
const $ = id => document.getElementById(id);
const say = (id, text) => { $(id).textContent = text; };
function button(text, action) {
  const b = document.createElement("button");
  b.textContent = text;
  b.onclick = action;
  return b;
}
let items = [], current, clipVersion = 0, urls = [], busy = 0;
const movie = $("movie");
const textFiles = ["project.json","diary.md","transcript.md","manual.md"];
const PAGE = 30;
const AI_TIMEOUT_MS = 180000;
const {
  folderName, validFile, fileUrl, storeHeaders, READ_TIMEOUT_MS,
  localFolders, pool, read, readProject, ensure, remoteFolders, clearBodyCache
} = createHistoryReader({api,timed,checkLibraryOwner});
// 返事が来ないまま待ち続けない。use には本文を読み終えるまでを渡す
async function timed(path, init, ms, use) {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  init?.signal?.throwIfAborted();
  init?.signal?.addEventListener("abort",stop,{once:true});
  const timer = setTimeout(stop, ms);
  try { return await use(await fetch(path, { ...init, signal: ctl.signal })); }
  catch (e) {
    init?.signal?.throwIfAborted();
    if (ctl.signal.aborted) throw Object.assign(new Error("時間内に返事がありませんでした。"),{temporary:true});
    // Access のログインが切れたときも、別ドメインへ送られてここに来る
    if (e instanceof TypeError) throw Object.assign(new Error("サーバーにつながりません。通信を確かめるか、別のタブで画面コーチを開いてログインし直してから、もう一度お試しください。"),{network:true});
    throw e;
  }
  finally { clearTimeout(timer); init?.signal?.removeEventListener("abort",stop); }
}
function api(path, init, ms = READ_TIMEOUT_MS) {
  return timed(path, init, ms, async res => {
    const result = await res.json().catch(e => { if (e.name === "AbortError") throw e; return null; });
    if (!res.ok || !result) throw Object.assign(new Error(result?.error || "Access に再ログインしてからお試しください。"),
      {status:res.status,code:result?.code});
    return result;
  });
}
let editorLocked = false, loading = false, switching = false, selection = 0;
const backups = historyDrafts({
  window,document,button,confirm:text=>confirm(text),current:()=>current,
  config:()=>api("/api/config",{cache:"no-store"}),locked:()=>editorLocked || busy > 0
});
function lockEditor(locked) {
  editorLocked = locked;
  document.querySelector("main").inert = locked;
  $("manual").disabled = $("project").disabled = locked || !current?.ready;
  $("detail").setAttribute("aria-busy", String(locked));
}
const requiresList = new Set(["ask","makeReport"]);
const runningActions = new Set();
function updateListActions() {
  for (const id of requiresList) $(id).disabled = !items.length || runningActions.has(id);
}
function run(id, target, action) {
  $(id).onclick = () => perform(id,target,action);
}
async function perform(id,target,action) {
  if (editorLocked || $(id).disabled) return;
  const start = current;
  if (id === "remove") lockEditor(true);
  $(id).disabled = true;
  if (requiresList.has(id)) runningActions.add(id);
  busy++;
  try { await action(); }
  catch (e) { if (e.name !== "AbortError" && (start === current || !["message","manualStatus"].includes(target))) say(target, e.message); }
  finally {
    busy--;
    runningActions.delete(id);
    $(id).disabled = requiresList.has(id) && !items.length;
    if (id === "remove") lockEditor(false);
    if ((id === "cloud" || id === "fetchMore") && [document.body, $("cancelList")].includes(document.activeElement)) {
      ($(id).hidden ? $("cloud") : $(id)).focus({preventScroll:true});
    }
  }
}
// 本文は manual.md に、画像は書き出した HTML にだけ残る。片方を残しても、もう片方は未保存のまま扱う
const textUnsaved = item => item.manual !== item.savedManual;
const hasChanges = item => textUnsaved(item) || item.shotsChanged ||
  (item.projectDraft != null && item.projectDraft.trim() !== item.project);
const dirty = () => items.some(hasChanges);
window.addEventListener("beforeunload", e => {
  if (busy || dirty() || reportEdited || workEdited) { e.preventDefault(); e.returnValue = ""; }
});

const { write, remember } = createHistoryWriter({
  window, api, timed,
  onConflictChange(item,name) {
    if (current === item) showConflict(item,name);
  }
});

function showConflict(item,name) {
  if (name==="diary.md") return;
  const manual = name === "manual.md", panel = $(manual ? "manualConflict" : "projectConflict");
  panel.replaceChildren();
  panel.hidden = !item.conflicts.has(name);
  if (panel.hidden) return;
  const source = item.cloud ? "R2" : "PC";
  const disk = item.conflicts.get(name);
  const draft = () => manual ? item.manual : JSON.stringify({project:(item.projectDraft ?? item.project).trim()});
  const copy = button("編集内容を別名で保存", () => download(item.name+"-draft-"+name,draft(),"text/plain"));
  if (item.cloud && !disk) {
    panel.append("R2の保存結果を確認できません。下書きを控えてから保存先を確認してください。",copy);
    return;
  }
  const comparison = document.createElement("pre");
  comparison.textContent = "読み込み時\n" + (item.baselines.get(name)?.text ?? "（なし）") +
    "\n\n現在の" + source + "\n" + (disk?.text ?? "（削除済み）");
  const reload = button(source+"の内容を採用", () => {
    if (busy || item !== current || !confirm("表示した"+source+"の内容で " + name + " の編集内容を置き換えますか？")) return;
    if (manual) {
      $("manual").value = item.manual = item.savedManual = disk?.text ?? "";
      $("manual").dispatchEvent(new window.Event("documentchange"));
      item.revision++;
    } else {
      let tag;
      try { tag = disk ? JSON.parse(disk.text).project : item.transcript.match(/^- 案件：(.*)$/m)?.[1] || ""; } catch {}
      if (typeof tag !== "string") return say("message",source+"の案件情報が不正です。形式を確認してください。");
      $("project").value = item.project = item.projectDraft = tag;
      filters();
    }
    remember(item,name,disk);
    backups.changed(item,true);
    say(manual ? "manualStatus" : "message","表示した"+source+"の内容を採用しました。");
  });
  const replace = button(disk ? "編集内容で上書き" : "ファイルを再作成", async () => {
    if (busy || item !== current || !confirm(name + " に現在の編集内容を書き込みますか？")) return;
    await perform(manual ? "save" : "assign",manual ? "manualStatus" : "message",()=>saveDraft(item,name,disk));
  });
  panel.append("現在の編集内容は入力欄に残っています。画像は別途HTMLに保存してください。",comparison,copy,reload,replace);
}
function download(name,text,type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], {type:type+";charset=utf-8"}));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href),60000);
}

let nextBatch,allCloud=false;
const indexedMatches=searchIndex();
let pageIndex = 0, measuring = false;
const historySearch = createHistorySearch({window,$,say,ensure,tagged,render,filters,notice});
const { preload, stopSearch, searchBodies } = historySearch;

function notice() {
  const broken = items.filter(item => item.failed.length);
  say("notice", (items.length ? "記録を選んで詳細を確認できます。" : nextBatch ? "続きの記録を読み込んでください。" : "この保存先には記録がありません。") +
    (broken.length ? broken.length + "件は読み込めないファイルがあります（⚠の記録）：" + broken[0].error.message : ""));
}
function opened() {
  if (!current?.ready) throw new Error("記録の読み込みが終わってからお試しください。");
  return current;
}
function prepareItems(found) {
  for (const item of found) {
    if (item.cloud && item.owner) {
      item.pinKey = "coach-pin-v1:"+JSON.stringify([item.owner,item.prefix,item.name]);
      try { item.pinned = window.localStorage.getItem(item.pinKey)==="1"; } catch { item.pinKey=null; }
    }
    item.videos = [...item.files].filter(([name])=>/\.(webm|mp4)$/.test(name)).map(([,file])=>file);
    Object.assign(item, { baselines:new Map(), conflicts:new Map(), revision:0, project: "", diary: "", transcript: "", manual: "", savedManual: "", shots: [], nextShot: 1, shotsChanged: false,
      title: "作業記録", ready: false, failed: item.error ? [...textFiles] : [],
      date: item.name.slice(0,15).replace(/(....)(..)(..)-(..)(..)(..)/, "$1/$2/$3 $4:$5:$6") });
  }
}
function showBatch(found) {
  nextBatch=found.next;
  allCloud=!!found.allCloud;
  const remote=typeof found.allCloud==="boolean";
  $("cloud").setAttribute("aria-current",String(remote));
  $("local").setAttribute("aria-current",String(!remote));
  say("usageTrend","");
  say("listStats","");
  $("fetchMore").hidden=!nextBatch;
  say("partialList",nextBatch?"一部のみ表示中です。検索・集計・バックアップは読込済みの一覧が対象です。":"");
  $("filtersArea").hidden=!items.length;
}
function showListStats(batch) {
  if (!batch.listStats) return;
  const {ms, files} = batch.listStats;
  const requests = batch.filter(item => item.projectRequested).length;
  say("listStats", `直近の R2 一覧取得　${files} ファイル・${ms} ms（設定確認を含む）　案件名の個別取得 ${requests} 回`);
}

async function loadProjects(list, progressId, signal) {
  const targets = list.filter(item => item.files.has("project.json") && !item.projectJob);
  if (!targets.length) return;
  let done = 0;
  const update = () => say(progressId, `案件名を確認中　${done} / ${targets.length} 件`);
  update();
  try {
    await pool(targets, async item => {
      await readProject(item, signal);
      signal?.throwIfAborted();
      done++;
      if (targets.length <= 10 || done % 10 === 0) update();
    });
  } finally { say(progressId, ""); }
}

// 一覧を差し替える前だけ中止できる。操作ボタンは編集中の main の外に置く。
async function browseCloud(options, stageProjects) {
  const controller = new AbortController();
  const {signal} = controller;
  const cancel = $("cancelList");
  cancel.onclick = () => controller.abort();
  say("listProgress", "R2 の一覧を取得中…");
  $("listBar").hidden = false;
  cancel.focus({preventScroll:true});
  try {
    let files = 0;
    const start = performance.now();
    const found = await remoteFolders("", false, options, {
      signal, onPage(count) {
        files = count;
        say("listProgress", `R2 の一覧を取得中　${count} ファイル取得済み`);
      }
    });
    found.listStats = { files, ms: Math.round(performance.now() - start) };
    prepareItems(found);
    if (stageProjects) await loadProjects(found, "listProgress", signal);
    signal.throwIfAborted();
    return found;
  } catch (error) {
    if (signal.aborted) say("notice", "一覧の読み込みを中止しました。");
    throw error;
  } finally {
    cancel.onclick = null;
    $("listBar").hidden = true;
    say("listProgress", "");
  }
}
async function load(source, cloud = false) {
  if (loading || busy > 1) throw new Error("処理が終わってから保存先を変更してください。");
  const drafts = items.filter(hasChanges);
  if (drafts.length && !confirm("画面で編集中の案件名・手順書・画像を破棄して記録を開き直しますか？端末に保存済みの下書きは残ります。")) return;
  stopSearch();
  loading = switching = true;
  lockEditor(true);
  $("local").disabled = $("cloud").disabled = $("fallback").disabled = true;
  try {
    if (drafts.length) clearBodyCache();
    const found = await source();
    if (!cloud) prepareItems(found);
    const list = found.sort((a,b) => b.name.localeCompare(a.name));
    if (drafts.length) {
      // 確認済みでも、開き直す記録が読めなければ元の編集を残す。
      const names = new Set(drafts.map(item => item.name));
      const first = list.find(item=>item.pinned) ?? list[0];
      const targets = list.filter(item => item===first || names.has(item.name));
      await pool(targets,ensure);
      if (targets.some(item => item.failed.length)) throw new Error("開き直す記録を読み込めないため、編集中の記録を残しました。");
    }
    switching = false;
    lockEditor(false);
    backups.flush(current);
    items = list;
    showBatch(found);
    answers.clear();
    clearReport();
    resetConditions();
    current = null;
    clearMovie();
    $("intro").hidden = false;
    $("detail").hidden = true;
    $("keyword").value = "";
    $("sources").replaceChildren();
    say("answer", "");
    say("notice", "記録を読み込んでいます…");
    filters();
    const initial = tagged().slice(0,PAGE);
    const projects = loadProjects(list, "projectProgress");
    if (initial.length) void select(initial[0]);
    await Promise.all([projects, preload(initial)]);
    showListStats(found);
    filters(true);
    notice();
  } finally {
    if (switching) lockEditor(false);
    loading = switching = false;
    $("local").disabled = $("cloud").disabled = $("fallback").disabled = false;
  }
}
run("cloud","notice",()=>load(()=>browseCloud({period:$("period").value.trim(),paged:$("paged").checked}, items.length > 0), true));
// 続きを開くときは既存の編集状態・再生位置・検索条件を保つ。
run("fetchMore","notice",async()=>{
  if (!nextBatch || loading || busy>1) return;
  stopSearch();
  loading=true;
  lockEditor(true);
  try {
    const added=await browseCloud(nextBatch, true);
    items=items.concat(added).sort((a,b)=>b.name.localeCompare(a.name));
    showBatch(added);
    showListStats(added);
    const list=filtered();
    if (current && list.includes(current)) pageIndex=Math.floor(list.indexOf(current)/PAGE);
    await preload(list.slice(pageIndex*PAGE,(pageIndex+1)*PAGE));
    filters(true);
    if (!current && filtered().length) await select(filtered()[0]);
    notice();
  } finally {
    loading=false;
    lockEditor(false);
  }
});
run("local","notice", () => {
  if (!window.showDirectoryPicker) return $("fallback").click();
  return load(async () => localFolders(await window.showDirectoryPicker()));
});
$("fallback").onchange = async () => {
  if (busy || loading) return;
  busy++;
  try {
    await load(async () => {
      const groups = new Map();
      for (const file of $("fallback").files) {
        const name = file.webkitRelativePath.split("/").at(-2);
        if (!folderName.test(name) || !validFile.test(file.name)) continue;
        if (!groups.has(name)) groups.set(name, { name, files: new Map() });
        groups.get(name).files.set(file.name, { size:file.size, getFile: () => file });
      }
      return [...groups.values()];
    });
  } catch(e) { say("notice", e.message); } finally { busy--; }
};
function filters(keep) {
  const chosen = $("filter").value;
  const tags = [...new Set(items.map(x => x.project).filter(Boolean))].sort();
  $("filter").replaceChildren(new Option("すべて",""), new Option("未分類","-"), ...tags.map(t => new Option(t, "+"+t)));
  $("filter").value = keep && [...$("filter").children].some(o => o.value === chosen) ? chosen : "";
  $("projects").replaceChildren(...tags.map(t => new Option(t,t)));
  render();
}
function conditions() {
  return [$("filter").value,$("keyword").value,$("fromDate").value,$("toDate").value,$("onlyPinned").checked,$("large").value];
}
function resetConditions() {
  $("filter").value = $("keyword").value = $("fromDate").value = $("toDate").value = "";
  $("onlyPinned").checked = false;
  $("large").value="";
  pageIndex = 0;
}
function tagged() {
  const [tag,,from,to,pins,large] = conditions();
  const minBytes = Number(large)*1048576;
  const start = from.replaceAll("-",""), end = to.replaceAll("-","");
  return items.filter(x => {
    const date = x.name.slice(0,8);
    return (!(minBytes>0) || x.videos.reduce((n,f)=>n+(byteSize(f)||0),0)>=minBytes) && (!pins || x.pinned) && (!start || date>=start) && (!end || date<=end) &&
      (!tag || tag === (x.project ? "+"+x.project : "-"));
  }).sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned));
}
function filtered(target = tagged()) {
  const query = $("keyword").value.trim();
  return query ? indexedMatches(target,query) : target;
}
const sizes = new WeakMap();
const byteSize = file => file.size ?? sizes.get(file);
function capacity(list) {
  const videos = list.flatMap(item=>item.videos);
  const missing = videos.filter(file=>!Number.isFinite(byteSize(file)));
  const bytes = videos.reduce((sum,file)=>sum+(byteSize(file)||0),0);
  const amount = bytes>=1073741824 ? (bytes/1073741824).toFixed(2)+" GiB" :
    bytes>=1048576 ? (bytes/1048576).toFixed(1)+" MiB" : Math.ceil(bytes/1024)+" KiB";
  return {missing,text:videos.length ? "録画 "+videos.length+" 本"+(missing.length===videos.length ? "" : " ・ "+amount)+
    (missing.length?"（"+missing.length+" 本の容量不明）":"") : ""};
}
$("measureSize").onclick = async () => {
  if (measuring) return;
  measuring = true;
  $("measureSize").disabled = true;
  const source = items;
  try {
    await pool(capacity(items).missing,async file=>{
      if (source!==items) return;
      try { sizes.set(file,(await file.getFile()).size); } catch { /* 権限切れは不明のまま */ }
    });
  } finally {
    measuring = false;
    $("measureSize").disabled = false;
    render();
  }
};
run("usageSample","usageTrend",async()=>{
  const sample=items;
  if(!allCloud || !sample.length || nextBatch) throw new Error("全期間の R2 一覧を最後まで開いてください。");
  const cfg=await api("/api/config",{cache:"no-store"});
  if (sample!==items || !cfg.userId || cfg.userId!==sample[0].owner || cfg.storePrefix!==sample[0].prefix) throw new Error("R2 を開き直してください。");
  const key="coach-storage-v1:"+JSON.stringify([cfg.userId,cfg.storePrefix]);
  const data=JSON.parse(window.localStorage.getItem(key)||"{}");
  const day=new Date().toLocaleDateString("sv-SE");
  data[day]=sample.reduce((n,item)=>n+[...item.files.values()].reduce((sum,file)=>sum+file.size,0),0);
  const recent=Object.entries(data).sort(([a],[b])=>a.localeCompare(b)).slice(-30);
  window.localStorage.setItem(key,JSON.stringify(Object.fromEntries(recent)));
  say("usageTrend",recent.map(([date,size])=>date+"　"+(size/1048576).toFixed(2)+" MiB").join("\n"));
});
function renderGroups(list) {
  const groups=new Map(),mode=$("groupBy").value;
  for(const item of list) {
    const group=mode==="project" ? item.project || "未分類" : item.date.slice(0,mode==="year"?4:7);
    if (!groups.has(group)) groups.set(group,[]);
    groups.get(group).push(item);
  }
  say("breakdown",[...groups].sort(([a],[b])=>b.localeCompare(a)).map(([g,rows])=>g+"　"+rows.length+" 件 "+capacity(rows).text).join("\n"));
}
$("capacityPanel").ontoggle=()=>{if ($("capacityPanel").open) renderGroups(filtered());};
function render(list) {
  updateListActions();
  const values = conditions();
  const [,keyword,from,to] = values;
  const hasFilter = values.some(Boolean);
  const invalid = !!(from && to && from>to);
  const target = !list || keyword.trim() ? tagged() : list;
  list ??= filtered(target);
  const remaining = keyword.trim() ? target.filter(item=>!item.ready).length : 0;
  $("clearFilters").hidden = !hasFilter;
  $("noMatches").hidden = !items.length || !hasFilter || !!list.length || !!remaining || invalid;
  $("searchAll").hidden = !remaining || historySearch.running;
  if (!historySearch.running) say("searchState",invalid ? "終了日は開始日以降にしてください。" :
    remaining ? `対象 ${target.length} 件のうち未読 ${remaining} 件。現在は読み込み済みの内容と一覧情報で絞り込んでいます。` : "");
  say("stats", list.length + " / " + items.length + " 件");
  const total = capacity(list);
  say("recordingSize",total.text);
  if ($("capacityPanel").open) renderGroups(list);
  $("measureSize").hidden = !items.some(item=>item.videos.some(file=>file.getFile && !Number.isFinite(byteSize(file))));
  const pages = Math.ceil(list.length/PAGE);
  pageIndex = Math.max(0,Math.min(pageIndex,pages-1));
  const start = pageIndex*PAGE;
  $("pages").hidden = pages<=1;
  $("prevPage").disabled = !pageIndex;
  $("more").hidden = pages<=1;
  $("more").disabled = pageIndex+1>=pages;
  say("pageInfo",`${pageIndex+1} / ${pages} ページ`);
  const focused=$("list").contains(document.activeElement) ? document.activeElement.dataset.folder : null;
  $("list").replaceChildren(...list.slice(start,start+PAGE).map(item => {
    const b = button((item.pinned?"★ ":"")+item.title, () => select(item));
    b.dataset.folder=item.name;
    b.setAttribute("aria-current", String(current === item));
    const meta = document.createElement("small");
    meta.textContent = [(item.failed.length ? "⚠ 読み込めないファイルあり" : ""),item.date,item.project || "未分類",
      capacity([item]).text,item.ready ? "" : "選ぶと内容を読み込みます"].filter(Boolean).join(" ・ ");
    b.append(meta);
    return b;
  }));
  if (focused) [...$("list").children].find(b=>b.dataset.folder===focused)?.focus({preventScroll:true});
}
async function turnPage(delta) {
  const list = filtered();
  const next = pageIndex+delta;
  if (next<0 || next*PAGE>=list.length) return;
  stopSearch();
  pageIndex = next;
  $("list").scrollTop = 0;
  render(list);
  const slice = list.slice(next*PAGE,(next+1)*PAGE);
  const source = items;
  if (await preload(slice) && source===items) { filters(true); notice(); }
}
$("more").onclick = ()=>turnPage(1);
$("prevPage").onclick = ()=>turnPage(-1);
$("clearFilters").onclick = $("showAll").onclick = () => {
  stopSearch();
  resetConditions();
  narrow();
  $("keyword").focus();
};
async function changeConditions(auto=true) {
  stopSearch();
  pageIndex = 0;
  $("list").scrollTop = 0;
  narrow();
  if (!$("keyword").value.trim()) return;
  const candidates = tagged();
  const count = candidates.filter(item=>!item.ready).length;
  if (!count || (auto && count>PAGE)) return;
  if (await searchBodies(auto,candidates,true) && !editorLocked) narrow();
}
$("groupBy").onchange=()=>render();
$("large").onchange=$("filter").onchange = $("fromDate").onchange = $("toDate").onchange =
  $("onlyPinned").onchange = $("keyword").oninput = ()=>changeConditions();
$("searchAll").onclick = ()=>changeConditions(false);
$("cancelSearch").onclick = ()=>{ stopSearch(); filters(true); narrow(); };
$("pin").onclick = ()=>{
  if (!current || editorLocked) return;
  stopSearch();
  const item=current;
  item.pinned=!item.pinned;
  if (item.pinKey) {
    try {
      if (item.pinned) window.localStorage.setItem(item.pinKey,"1");
      else window.localStorage.removeItem(item.pinKey);
    } catch { item.pinKey=null; }
  }
  updatePin(item);
  pageIndex = Math.max(0,Math.floor(filtered().indexOf(item)/PAGE));
  narrow();
};
function updatePin(item) {
  $("pin").setAttribute("aria-pressed",String(!!item.pinned));
  say("pin",item.pinned ? "★ ピン留めを解除" : "☆ ピン留め");
  say("pinNote",!item.pinned ? "" : item.pinKey ? "このブラウザーに保存しました。" : "この一覧を開いている間のみ有効です。");
}
function narrow() {
  clearReport();
  const list = filtered();
  $("sources").replaceChildren();
  say("answer","");
  if (list.length && !list.includes(current)) { void select(list[0]); return; }
  if (!list.length && current) {
    backups.flush(current);
    clearMovie();
    current = null;
    $("detail").hidden = true;
  }
  render(list);
}
function clearMovie() {
  ++clipVersion;
  movie.ontimeupdate = null;
  movie.pause();
  movie.removeAttribute("src");
  movie.replaceChildren();
  movie.load();
  urls.forEach(url => URL.revokeObjectURL(url));
  urls = [];
  $("cues").replaceChildren();
  $("get").removeAttribute("href");
}
async function select(item) {
  if (switching || !items.includes(item)) return;
  backups.flush(current);
  const ticket = ++selection;
  current = item;
  if (!item.ready) {
    showDetail(item);
    await ensure(item);
    if (item !== current || ticket !== selection) return;
  }
  showDetail(item);
  playClip();
}
function showDetail(item) {
  void backups.show(item);
  render();
  $("intro").hidden = true;
  $("detail").hidden = false;
  say("title", item.title);
  say("folder", item.date);
  $("protect").hidden=!item.cloud;
  say("protect",item.protected?"削除保護を解除":"削除保護");
  $("remove").disabled=!!item.protected;
  $("handoff").disabled=!item.ready;
  updatePin(item);
  $("project").value = item.projectDraft ?? item.project;
  say("message", item.failed.length ? "読み込めないファイル：" + item.failed.join("、") + "（" + item.error.message + "）" : "");
  say("manualStatus", "");
  say("removeStatus", "");
  $("manual").value = item.manual;
  $("manual").dispatchEvent(new window.Event("documentchange"));
  say("diary", item.diary || (item.failed.includes("diary.md") ? "日記を読み込めませんでした" : "日記なし"));
  say("transcript", item.transcript || (item.failed.includes("transcript.md") ? "文字起こしを読み込めませんでした" : "文字起こしなし"));
  const clips = [...item.files.keys()].filter(k => /\.(mp4|webm)$/.test(k)).sort((a,b) => a.localeCompare(b, "ja", { numeric: true }));
  $("clip").replaceChildren(...clips.map(name => new Option(name,name)));
  $("player").hidden = !clips.length;
  $("manual").disabled = $("project").disabled = editorLocked || !item.ready;
  showConflict(item,"manual.md");
  showConflict(item,"project.json");
  $("removal").hidden = !item.cloud;
  if (!item.ready) { clearMovie(); say("message", "記録を読み込んでいます…"); say("diary", ""); say("transcript", ""); }
  showShots();
}
$("project").oninput = () => {
  if (!editorLocked && current?.ready) { current.projectDraft = $("project").value; backups.changed(current); }
};
run("assign","message",() => saveDraft(opened(),"project.json"));
async function saveDraft(item,name,expected) {
  if (name === "manual.md") {
    const text = item.manual;
    if (!text.trim()) throw new Error("本文を入力してください。");
    if ($("keepVersions").checked && item.savedManual && item.savedManual!==text) {
      const {db}=await workDB(item.owner);
      await db.put({id:crypto.randomUUID(),title:"手順書 "+item.name,text:expected?.text ?? item.savedManual,folder:item.name});
    }
    await write(item,name,text,expected);
    item.savedManual = text;
    backups.changed(item,true);
    if (item === current) say("manualStatus",textUnsaved(item) ? "保存中の追加編集は未保存です。" :
      "本文を保存しました。" + (item.shotsChanged ? "画像を残すにはHTMLを保存してください。" : ""));
  } else {
    item.projectDraft = $("project").value;
    const project = item.projectDraft.trim();
    await write(item,name,JSON.stringify({ project }),expected);
    item.project = project;
    backups.changed(item,true);
    filters(true);
    if (item === current) say("message",item.projectDraft.trim() === project ? "案件を保存しました。" : "保存中の追加編集は未保存です。");
  }
}

function objectUrl(blob) {
  const url = URL.createObjectURL(blob);
  urls.push(url);
  return url;
}
async function playClip() {
  clearMovie();
  const item = current, file = $("clip").value, version = clipVersion;
  if (!file) return;
  try {
    const blob = item.cloud ? null : await item.files.get(file).getFile();
    if (version !== clipVersion) return;
    movie.src = blob ? objectUrl(blob) : fileUrl(item,file);
    $("get").href = movie.src;
    $("get").download = file;
    const vtt = await read(item, file.replace(/\.\w+$/, ".vtt"));
    if (version !== clipVersion) return;
    const cues = parseVtt(vtt);
    if (!cues.length) { say("cues","この録画には字幕がありません。"); return; }
    const track = document.createElement("track");
    track.default = true;
    track.kind = "subtitles";
    track.srclang = "ja";
    track.src = objectUrl(new Blob([vtt], {type:"text/vtt"}));
    movie.append(track);
    const buttons = cues.map(c => button(c.time + "　" + c.text, () => { movie.currentTime = c.start; movie.play().catch(() => say("message","再生ボタンを押してください。")); }));
    $("cues").replaceChildren(...buttons);
    movie.ontimeupdate = () => {
      if (version !== clipVersion) return;
      cues.forEach((c,i) => buttons[i].setAttribute("aria-current", String(movie.currentTime >= c.start && movie.currentTime < c.end)));
    };
  } catch(e) { if (version === clipVersion) say("message", e.message); }
}
$("clip").onchange = playClip;
movie.onerror = () => { if (movie.getAttribute("src")) say("message","動画を再生できません。ファイルとログインを確認してください。"); };

function showShots() {
  const item = current;
  $("shots").replaceChildren(...item.shots.map(shot => {
    const card = document.createElement("div");
    const img = new Image();
    img.src = shot.data;
    img.alt = shot.marker;
    const caption = document.createElement("input");
    caption.value = shot.label;
    caption.maxLength = 140;
    caption.setAttribute("aria-label", shot.marker + " の説明");
    caption.oninput = () => { if (editorLocked || item !== current) return; item.revision++; shot.label = caption.value; item.shotsChanged = true; };
    const remove = button("削除", () => {
      if (editorLocked || current !== item || !item.shots.includes(shot)) return;
      item.revision++;
      item.shots.splice(item.shots.indexOf(shot), 1);
      item.manual = item.manual.replaceAll(shot.marker, "");
      backups.changed(item);
      $("manual").value = item.manual;
      $("manual").dispatchEvent(new window.Event("documentchange"));
      item.shotsChanged = item.shots.length > 0;
      showShots();
    });
    remove.setAttribute("aria-label",shot.marker+" を削除");
    card.append(img, shot.marker, caption, remove);
    return card;
  }));
}
run("capture","message", () => {
  opened();
  if (!movie.videoWidth || movie.readyState < 2 || movie.seeking) throw new Error("動画を再生し、保存したい場面で一時停止してください。");
  if (current.shots.length >= 12) throw new Error("1つの手順書には12枚まで追加できます。");
  movie.pause();
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1600/movie.videoWidth, 1200/movie.videoHeight);
  canvas.width = Math.round(movie.videoWidth*scale);
  canvas.height = Math.round(movie.videoHeight*scale);
  canvas.getContext("2d").drawImage(movie,0,0,canvas.width,canvas.height);
  const marker = "[画像" + current.nextShot++ + "]";
  const label = $("clip").value + " " + movie.currentTime.toFixed(1) + "秒 " + ($("cues").querySelector('[aria-current="true"]')?.textContent || "");
  current.revision++;
  current.shots.push({ marker, label: label.slice(0,140), data: canvas.toDataURL("image/jpeg",.9) });
  current.shotsChanged = true;
  showShots();
  say("message", marker + " を追加しました。下の手順書で説明を編集できます。");
});
$("handoff").onclick=async()=>{
  const item=current;
  if (!item?.ready || busy || editorLocked) return;
  if (dirty()) return say("message","編集中の手順書や画像、案件名を保存してから引き継いでください。");
  const source=item.diary.trim() || item.transcript.trim() || item.manual.trim();
  if (!source) return say("message","引き継げる本文がありません。");
  $("handoff").disabled=true;
  try {
    const cfg=await api("/api/config",{cache:"no-store"});
    if (!cfg.userId || (item.cloud && (cfg.userId!==item.owner || cfg.storePrefix!==item.prefix)))
      throw new Error("同じ利用者で履歴を開き直してください。");
    if (current!==item || busy || dirty()) return;
    const text=excerpt(item.date+"\n"+source,1500);
    window.sessionStorage.setItem("coach-handoff-v1",JSON.stringify({owner:cfg.userId,text,expires:Date.now()+600000}));
    window.location.assign("/");
  } catch { say("message","引き継げません。ログイン状態とブラウザーの一時保存設定を確認してください。"); }
  finally { $("handoff").disabled=false; }
};
const today=new Date();
$("reportDate").value=new Date(+today-today.getTimezoneOffset()*60000).toISOString().slice(0,10);
let reportEdited=false,workEdited=false;
$("reportText").oninput=()=>{reportEdited=true;};
$("workText").oninput=()=>{workEdited=true;};
function clearReport() {
  if (reportEdited) {
    say("reportStatus","条件変更前の編集中の報告書を保持しています。");
    return;
  }
  $("saveReport").onclick=null;
  $("reportText").value="";
  $("reportText").dispatchEvent(new window.Event("documentchange"));
  $("keepReport").hidden=$("saveReport").hidden=$("reportText").hidden=true;
  say("reportText","");
  say("reportStatus","");
}
$("reportDate").onchange=$("reportKind").onchange=clearReport;
run("makeReport","reportStatus",async()=>{
  const previous=$("reportText").value;
  if (reportEdited && !confirm("編集中の報告書を新しい結果で置き換えますか？")) return;
  const kind=$("reportKind").value;
  const [from,to]=reportRange($("reportDate").value,kind);
  const query=()=>JSON.stringify([...conditions(),$("reportDate").value,$("reportKind").value]);
  const before=query();
  const inPeriod=item=>{
    const day=item.date.slice(0,10).replaceAll("/","-");
    return day>=from && day<=to;
  };
  const scope=tagged().filter(inPeriod);
  if (!scope.length) throw new Error("対象期間と一覧の絞り込みに一致する記録がありません。");
  if (scope.length>100 && !$("keyword").value.trim()) throw new Error("対象候補が100件を超えます。案件・期間で絞り込んでください。");
  if (!await searchBodies(false,scope) || query()!==before) return;
  const rows=filtered().filter(inPeriod).sort((a,b)=>a.name.localeCompare(b.name))
    .map(item=>({item,text:item.diary.trim() || item.transcript.trim() || item.manual.trim()})).filter(row=>row.text);
  if (!rows.length) throw new Error("対象期間に本文のある記録がありません。");
  if (rows.length>100) throw new Error("100件以内になるよう案件や期間で絞り込んでください。");
  const label=kind==="weekly"?"週報":"日報";
  const limit=Math.floor(55000/rows.length);
  const titles=rows.map(({item})=>item.date+" "+item.title.slice(0,45));
  const omitted=scope.some(item=>item.failed.length) ? "読み込めなかったファイルがあります。\n" : "";
  if (!confirm(label+"のため次の"+rows.length+"件の日記（ない場合は文字起こしまたは手順書）の抜粋を OpenAI に送ります。\n"+omitted+titles.join("\n"))) return;
  const material=label+" "+from+" 〜 "+to+"\n"+rows.map(({item,text},i)=>
    "["+(i+1)+"] "+item.date+"\n"+excerpt(text,limit)).join("\n\n");
  say("reportStatus","作成しています…");
  const result=await ai(kind,material);
  const visible=new Set(filtered());
  if (before!==query() || rows.some(({item})=>!visible.has(item))) return say("reportStatus","対象が変わったため、結果を表示しません。");
  const text=result+"\n\n## 参照した記録\n"+rows.map(({item},i)=>"- ["+(i+1)+"] "+item.date).join("\n");
  if (reportEdited && previous!==$("reportText").value) throw new Error("作成中に編集されたため上書きしませんでした。");
  reportEdited=false;
  reportOwner=rows[0].item.owner;
  $("reportText").value=text;
  $("reportText").dispatchEvent(new window.Event("documentchange"));
  reportName=label+" "+from+" 〜 "+to;
  $("keepReport").hidden=false;
  $("reportText").hidden=$("saveReport").hidden=false;
  $("saveReport").onclick=()=>download(kind+"-"+from+".md",$("reportText").value+"\n","text/markdown");
  say("reportStatus",omitted+from+" 〜 "+to+" ・ "+rows.length+" 件から作成しました。");
});

let reportName,reportOwner;
const aiJobs=new Map();
const answers=new Map();
$("aiStop").onclick=()=>{ for (const ctl of aiJobs.keys()) ctl.abort(); };
function showJobs() {
  $("aiBar").hidden=!aiJobs.size;
  say("aiProgress",[...aiJobs.values()].join("・")+"　すべて中止しても料金が発生する場合があります。");
}
async function aiRequest(path,body,label) {
  const ctl=new AbortController();
  aiJobs.set(ctl,label);
  showJobs();
  try {
    const result=await api(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:ctl.signal},AI_TIMEOUT_MS);
    ctl.signal.throwIfAborted();
    return result;
  } catch(error) {
    if (ctl.signal.aborted) throw new Error("応答待ちを中止しました。同じ操作で再試行できます。");
    throw error;
  } finally { aiJobs.delete(ctl); showJobs(); }
}
async function ai(kind,material,question,template,owner=current?.owner) {
  const body={kind,material,question,template,owner};
  const key=JSON.stringify(body);
  if (answers.has(key)) return answers.get(key);
  if (owner) {
    const limits=await api("/api/limits").catch(()=>null);
    const warning=quotaMessage(limits,1);
    if (warning) throw new Error(warning);
  }
  const data=await aiRequest("/api/history/ai",body,"AI で作成中");
  if (!data.answer) throw new Error("回答が得られませんでした。");
  if (!data.incomplete) {
    if (answers.size>=10) answers.delete(answers.keys().next().value);
    answers.set(key,data.answer);
  }
  return data.answer+(data.incomplete ? "\n【出力が途中で終了しました】" : "");
}
run("ask","answer",async () => {
  const question = $("question").value.trim();
  const query = () => JSON.stringify([...conditions(),$("question").value]);
  const start = query();
  if (question && !await searchBodies()) return;
  if (start !== query()) return;
  const list = filtered().filter(x => x.diary || x.transcript || x.manual);
  $("sources").replaceChildren();
  if (!question || !list.length) throw new Error("本文のある記録を開いて、質問を入力してください。");
  const results = rank(list,question);
  if (!results.length) throw new Error("質問に近い記録が見つからないため、送信していません。記録に出てくる言葉で質問してください。");
  // 何を送るかを、送る前に確かめてもらう
  if (!confirm(`次の${results.length}件の抜粋を OpenAI に送ります。よろしいですか？\n\n` +
      results.map(({item}) => `・${item.date} ${item.title.slice(0,60)}`).join("\n"))) { say("answer","送信をやめました。"); return; }
  say("answer","記録を調べています…");
  const response = await ai("search",results.map(({item,text}, i) => `[${i+1}] ${item.date}\n${text}`).join("\n\n"),question);
  const visible = new Set(filtered());
  if (start !== query() || !results.every(r => visible.has(r.item))) return say("answer","検索条件が変わりました。もう一度質問してください。");
  say("answer",response);
  $("sources").replaceChildren(...results.map(({item},i) => button(`[${i+1}] ${item.date} ${item.title}`, () => {
    pageIndex = Math.max(0,Math.floor(filtered().indexOf(item)/PAGE));
    select(item);
  })));
});
$("manual").oninput = () => {
  if (!editorLocked && current?.ready) { current.manual = $("manual").value; current.revision++; backups.changed(current); }
};
run("generate","manualStatus",async () => {
  const item = opened(), previous = item.manual, revision = item.revision, ticket = selection;
  if (previous && !confirm("編集中の本文を生成結果で置き換えますか？")) return;
  say("manualStatus","作成しています…");
  let material = [item.diary,item.transcript].join("\n").trim();
  if (!item.transcript) {
    for (const name of [...item.files.keys()].filter(n => n.endsWith(".vtt")).sort()) {
      material += "\n" + (await read(item,name));
      if (material.length > 54000) break;
    }
  }
  if (ticket !== selection || current !== item || revision !== item.revision) throw new Error("編集中のため生成を中止しました。");
  const notes = item.shots.map(s => s.marker + " " + s.label).join("\n");
  if (!material.trim() && !notes) throw new Error("文字起こし、日記、字幕、または画像の説明が必要です。");
  const template=$("manualTemplate").value;
  const result = await ai("manual",excerpt(material,54000) + "\n画面メモ\n" + notes,undefined,template);
  if (template!==$("manualTemplate").value) throw new Error("手順書の形式が変わったため、上書きしませんでした。");
  if (ticket !== selection || current !== item || revision !== item.revision) throw new Error("生成中に本文・画像または選択が変わったため、上書きしませんでした。");
  item.manual = result;
  backups.changed(item,true);
  if (current === item) {
    $("manual").value = result;
    $("manual").dispatchEvent(new window.Event("documentchange"));
    say("manualStatus","下書きを作成しました。内容と画像の位置を確認してください。");
  }
});
run("save","manualStatus",() => saveDraft(opened(),"manual.md"));
run("export","manualStatus",() => {
  const item = opened();
  if (!item.manual.trim() && !item.shots.length) throw new Error("手順書の本文または画像が必要です。");
  const html = manualHtml(item.title + " 操作手順書", item.manual,item.shots);
  download(item.name+"-manual.html",html,"text/html");
  item.shotsChanged = false;
  // manual.md に書けない記録では、HTML が本文の唯一の残し先になる
  if (!(item.cloud || item.dir) || item.failed.includes("manual.md")) item.savedManual = item.manual;
  say("manualStatus","ダウンロードを開始しました。ファイルを確認してください。" +
    (textUnsaved(item) ? "本文は履歴にまだ保存していません。「本文を履歴に保存」を押してください。" : ""));
});
function versions(item) {
  return [...item.files.keys()].sort().map(name => ({name,etag:item.files.get(name).etag}));
}
function fileSummary(item) {
  const files = versions(item);
  const size = [...item.files.values()].reduce((n, file) => n + file.size, 0);
  return `${files.length}ファイル・${(size/1048576).toFixed(1)}MB\n` +
    files.slice(0,12).map(f => "・" + f.name).join("\n") + (files.length > 12 ? `\nほか${files.length-12}件` : "");
}
async function changeFolder(item, action) {
  const files = action === "restore" ? undefined : versions(item);
  const result = await api("/api/history/" + action, {
    method:"POST", headers:{"Content-Type":"application/json","X-Store-Prefix":encodeURIComponent(item.prefix)},
    body:JSON.stringify({folder:item.name, version:item.version, files,retention:action==="delete"?Number($("retention").value):0})
  });
  if (!result.ok || (files && result.count !== files.length)) throw new Error("操作結果を確認できません。一覧を開き直してください。");
  return result;
}
try { $("retention").value=window.localStorage.getItem("coach-retention") || "0"; } catch {}
$("retention").onchange=()=>{
  try { window.localStorage.setItem("coach-retention",$("retention").value); } catch {}
  $("trashList").replaceChildren();
  say("trashStatus","ごみ箱を読み込み直してください。");
};
run("protect","removeStatus",async()=>{
  const item=opened();
  if (!item.cloud || busy>1 || (item.protected && !confirm("この記録の削除保護を解除しますか？"))) return;
  const result=await changeFolder(item,item.protected?"unprotect":"protect");
  item.protected=!item.protected;
  item.version=result.version;
  if (item===current) {
    say("protect",item.protected?"削除保護を解除":"削除保護");
    $("remove").disabled=item.protected;
    say("removeStatus",item.protected?"R2 の削除を保護しました。":"保護を解除しました。");
  }
});
async function loadTrash() {
  $("trashList").replaceChildren();
  say("trashStatus","読み込んでいます…");
  const trash = (await remoteFolders("",true)).sort((a,b) => b.changed - a.changed);
  say("trashStatus",trash.length ? trash.length + " 件" : "ごみ箱は空です。");
  for (const item of trash) {
    const row = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = item.name;
    const info = document.createElement("small");
    info.textContent = "移動日 " + new Date(item.changed).toLocaleString("ja-JP") + " ・ " + fileSummary(item).split("\n")[0];
    const restore = button("復元", () => act("restore"));
    const purge = button("完全削除", () => act("purge"));
    purge.className = "danger";
    const until=item.until || 0;
    if (until>Date.now()) {
      purge.disabled=true;
      info.textContent+=" ・ "+new Date(until).toLocaleString("ja-JP")+" まで保護";
    }
    async function act(action) {
      if (busy || editorLocked) return;
      const permanent = action === "purge";
      if (permanent && !confirm("R2 から完全に削除します。元に戻せません。よろしいですか？\n\n" + item.name + "\n" + fileSummary(item))) return;
      busy++;
      lockEditor(true);
      try {
        await changeFolder(item,action);
        row.remove();
        say("trashStatus",permanent ? "完全に削除しました。" : "復元しました。「自分のR2」を押すと一覧に反映されます。");
      } catch (e) { say("trashStatus",e.message); }
      finally { busy--; lockEditor(false); }
    }
    row.append(title,info,restore,purge);
    $("trashList").append(row);
  }
}
run("trashLoad","trashStatus",loadTrash);

run("remove","removeStatus",async () => {
  const item = opened();
  if (!item.cloud || busy > 1) throw new Error("ほかの処理が終わってから R2 の記録を選んでください。");
  say("removeStatus","対象のファイルを確認しています…");
  const latest = (await remoteFolders(item.name)).find(x => x.name === item.name && x.prefix === item.prefix);
  if (!latest || item !== current || latest.version !== item.version ||
      JSON.stringify(versions(latest)) !== JSON.stringify(versions(item)))
    throw new Error("記録が更新されています。変更内容を控え、R2 を開き直してください。");
  say("removeStatus","");
  if (!$("retention").checkValidity()) throw new Error("ごみ箱の保護期間を確認してください。");
  if (!confirm(`R2 のごみ箱へ移動します。あとから復元できます。完全削除の保護期間は ${Number($("retention").value)} 日です。\n\n${item.date} ${item.title}（${item.project || "未分類"}）\n` +
      fileSummary(item) + (hasChanges(item) ? "\n\n画面の編集内容や画像はごみ箱から復元できません。端末に保存した下書きは残ります。" : ""))) return;
  say("removeStatus","移動しています…");
  await backups.flush(item);
  await changeFolder(item,"delete");
  clearMovie();
  $("trashList").replaceChildren();
  say("trashStatus","ごみ箱を読み込むと復元できます。");
  clearReport();
  items = items.filter(x => x !== item);
  $("filtersArea").hidden=!items.length;
  $("sources").replaceChildren();
  say("answer","");
  filters(true);
  if (item === current) {
    const next = filtered()[0];
    if (next) void select(next);
    else { current = null; $("detail").hidden = true; $("intro").hidden = !$("noMatches").hidden; }
  }
  notice();
  say("notice", `${item.date} の記録を移動しました。「R2 のごみ箱」から復元できます。` + $("notice").textContent);
});

let workRows=[],workUser;
function checkLibraryOwner(owner) {
  if (workUser && owner!==workUser) {
    workRows=[];
    workUser=undefined;
    $("workList").replaceChildren();
    displayWork();
    say("workStatus","利用者が変わったため控えを閉じました。");
  }
  if (reportOwner && owner!==reportOwner) {
    reportEdited=false;
    reportOwner=undefined;
    clearReport();
  }
}
async function workDB(expected) {
  const cfg=await api("/api/config",{cache:"no-store"});
  checkLibraryOwner(cfg.userId);
  if (!cfg.userId || (expected && expected!==cfg.userId)) throw new Error("元の利用者でログインしてください。");
  return {db:library(window,cfg.userId),owner:cfg.userId};
}
function selectedWork() { return workRows.find(row=>row.id===$("workList").value); }
function displayWork() {
  const row=selectedWork();
  workEdited=false;
  $("workEditor").hidden=!workRows.length;
  $("workList").dataset.last=row?.id || "";
  $("workText").value=row?.text || "";
  $("workText").dispatchEvent(new window.Event("documentchange"));
  $("workResume").hidden=!row?.parts;
  $("workApply").hidden=!row?.folder;
  $("restoreDiary").hidden=!row?.diaryFolder;
}
$("workList").onchange=()=>{
  if (workEdited && !confirm("控えの編集を破棄しますか？")) { $("workList").value=$("workList").dataset.last; return; }
  displayWork();
};
async function reloadWork(id) {
  const {db,owner}=await workDB();
  const rows=await db.list();
  if(workEdited && !confirm("一覧を更新して控えの編集欄を置き換えますか？")) return;
  workUser=owner;
  workRows=rows;
  $("workList").replaceChildren(...rows.map(r=>new Option((r.parts?"未完了・":"")+new Date(r.updated).toLocaleString("ja-JP")+" "+r.title,r.id)));
  if (id) $("workList").value=id;
  displayWork();
  say("workStatus",rows.length ? rows.length+" 件の控え" : "このブラウザーに保存した控えはありません。");
}
run("workLoad","workStatus",()=>reloadWork());
async function keepWork(title,text,expected,folder,diaryFolder) {
  if (!text.trim() || !title) throw new Error("保存する本文を確認してください。");
  const {db}=await workDB(expected);
  const id=crypto.randomUUID();
  await db.put({id,title,text,folder,diaryFolder});
  if ($("workText").value===text) workEdited=false;
  await reloadWork(id);
}
run("keepReport","reportStatus",async()=>{
  const text=$("reportText").value;
  await keepWork(reportName,text,reportOwner);
  if (text===$("reportText").value) reportEdited=false;
  say("reportStatus","端末の控えに保存しました。");
});
run("workSave","workStatus",()=>keepWork(selectedWork()?.title,$("workText").value,workUser,selectedWork()?.folder,selectedWork()?.diaryFolder));
run("workExport","workStatus",()=>{
  if ($("workText").value) download("work.md",$("workText").value,"text/markdown");
});
run("workApply","workStatus",async()=>{
  const row=selectedWork(),item=opened();
  if (!row?.folder || row.folder!==item.name || (item.owner && item.owner!==workUser)) throw new Error("元の会話を選んでください。");
  await workDB(workUser);
  if (item!==current || row!==selectedWork() || !confirm("選択中の手順書の編集欄を置き換えますか？保存前に内容を確認してください。")) return;
  $("manual").value=$("workText").value;
  $("manual").dispatchEvent(new window.Event("documentchange"));
  $("manual").oninput();
  say("workStatus","編集欄に戻しました。内容を確認して保存してください。");
});
run("restoreDiary","workStatus",async()=>{
  const row=selectedWork(),item=opened(),text=$("workText").value;
  if (!row?.diaryFolder || item.name!==row.diaryFolder || !text.trim()) throw new Error("元の会話と日記の本文を確認してください。");
  if (item.owner && item.owner!==workUser) throw new Error("元の利用者で履歴を開き直してください。");
  const {db}=await workDB(workUser);
  if (item!==current || row!==selectedWork() || !confirm(item.name+" の現在の日記を端末に控えてから、編集欄の内容を "+(item.cloud?"R2":"PC")+" に保存しますか？")) return;
  if (item.diary) await db.put({id:crypto.randomUUID(),title:"作業日記 "+item.name,diaryFolder:item.name,text:item.diary});
  await write(item,"diary.md",text);
  item.diary=text;
  if (current===item) say("diary",text);
  if (text===$("workText").value) workEdited=false;
  say("workStatus","日記を保存しました。旧版は「控えを開く」で確認できます。");
});
run("workRemove","workStatus",async()=>{
  const row=selectedWork();
  if (!row || !confirm(row.title+" のこの控えを端末から削除しますか？")) return;
  const {db}=await workDB(workUser);
  if (row!==selectedWork()) return;
  await db.remove(row.id);
  workEdited=false;
  await reloadWork();
});
run("workReview","workStatus",async()=>{
  const row=selectedWork(),text=$("workText").value;
  if (!row || !text.trim()) throw new Error("整理する本文を選んでください。");
  if (text.length>60000) throw new Error("60,000文字以内に編集してください。");
  if (!confirm("本文を OpenAI に送り、解決済みの作業と TODO を整理して別の版に保存します。AI 利用 1 回分です。")) return;
  const owner=workUser;
  await workDB(owner);
  const result=await ai("review",text,undefined,undefined,owner);
  await keepWork("整理済み "+row.title,result,owner,undefined,row.diaryFolder);
});
run("workResume","workStatus",async()=>{
  const row=selectedWork();
  if (!row?.parts) return;
  const {db,owner}=await workDB(workUser);
  const latest=await db.get(row.id);
  if (!latest?.parts || latest.updated!==row.updated) throw new Error("控えが更新されました。開き直してください。");
  const {results,count}=planDiary(row.context,row.parts,row.results);
  const limits=await api("/api/limits");
  if (row!==selectedWork() || !confirm(quotaMessage(limits,count)+"未完了の会話を OpenAI に送ります。AI 利用 "+count+" 回分です。再開しますか？")) return;
  for (let i=0;i<results.length;i++) {
    if (results[i].text) continue;
    const data=await aiRequest("/api/diary",{...row.context,owner,transcript:row.parts[i]},"日記 "+(i+1)+" / "+results.length);
    if (!data.diary?.trim()) throw new Error("日記を取得できませんでした。");
    Object.assign(results[i],{text:data.diary,incomplete:!!data.incomplete});
    row.results=results;
    row.updated=await db.put(row);
  }
  const text=diaryMarkdown(row.parts,results,row.marks);
  await db.put(results.some(r=>r.incomplete) ? {...row,text} : {id:row.id,title:row.title,text,diaryFolder:row.diaryFolder});
  await reloadWork(row.id);
});
historyBackup({$,run,say,opened,filtered,dirty,api,timed,storeHeaders,fileUrl,remoteFolders,folderName,validFile,window,confirm:text=>confirm(text)});
