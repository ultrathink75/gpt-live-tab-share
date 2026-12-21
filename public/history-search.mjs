import { pool } from "./history-reader.mjs";

// ページ移動と全文検索の中断を一か所で管理する。
export function createHistorySearch({window,$,say,ensure,tagged,render,filters,notice}) {
  let search, prefetch;
  // 本文の先読みは表示中のページだけ。選択済みの本文と案件名の取得は中断しない。
  async function preload(list) {
    prefetch?.abort();
    const controller = prefetch = new AbortController();
    try {
      await pool(list,item=>ensure(item,controller.signal));
      return !controller.signal.aborted;
    } catch(e) {
      if (!controller.signal.aborted) throw e;
      return false;
    } finally {
      if (prefetch===controller) prefetch=null;
    }
  }
  function stopSearch() {
    prefetch?.abort();
    search?.abort();
    search = null;
    $("cancelSearch").hidden = true;
    say("searchState","");
  }
  async function searchBodies(delay = false, candidates = tagged(), preview = false) {
    stopSearch();
    const rest = candidates.filter(item=>!item.ready);
    if (!rest.length) return true;
    const controller = search = new AbortController();
    const {signal} = controller;
    $("searchAll").hidden = true;
    $("cancelSearch").hidden = false;
    let done = 0, previewTimer;
    const updatePreview = () => {
      previewTimer = undefined;
      if (!signal.aborted) render();
    };
    const progress = () => say("searchState",`本文を検索中　${done} / ${rest.length} 件`);
    progress();
    try {
      if (delay) await new Promise(resolve=>{
        const timer = window.setTimeout(resolve,300);
        signal.addEventListener("abort",()=>{window.clearTimeout(timer); resolve();},{once:true});
      });
      signal.throwIfAborted();
      await pool(rest,async item=>{
        signal.throwIfAborted();
        await ensure(item,signal);
        signal.throwIfAborted();
        if (++done % 5 === 0) progress();
        // 全文検索の途中でも結果を選べるようにする。AI や報告書の準備では一覧を動かさない。
        if (preview && previewTimer === undefined) {
          previewTimer = window.setTimeout(updatePreview, 300);
        }
      });
      signal.throwIfAborted();
      stopSearch();
      filters(true);
      notice();
      return true;
    } catch(e) {
      if (signal.aborted) return false;
      stopSearch();
      say("notice",e.message);
      return false;
    } finally {
      window.clearTimeout(previewTimer);
    }
  }
  return { preload, stopSearch, searchBodies, get running() { return !!search; } };
}
