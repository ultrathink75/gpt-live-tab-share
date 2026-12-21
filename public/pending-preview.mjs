import {foldSearch,searchTerms,containsTerms,previewMatcher} from "./search-text.mjs";
export function createPendingPreview(browser, {
  $, log, pendingSize, rescueLock, rescueStatus, store, textProblem, vttTime
}) {
  const { window, document, navigator, URL, Blob } = browser;

  const previewDialog = $("filePreview");
  const previewVideo = $("filePreviewVideo");
  let previewUrl;
  const previewCues = $("filePreviewCues");
  const cueSearch = $("filePreviewSearch");
  const cueStatus = $("filePreviewCueStatus");
  let subtitleTrack, subtitleUrl;

  // 動画の利用者確認が済んだ後、同じ保存先・会話・録画番号の字幕だけを読む。
  async function localSubtitles([prefix, folder, name]) {
    if (!/^recording-\d+\.(mp4|webm)$/.test(name)) return null;
    const key = [prefix, folder, name.replace(/\.[^.]+$/, ".vtt")];
    try {
      return await navigator.locks.request(rescueLock(key), {ifAvailable:true}, async lock => {
        if (!lock) return {message:"字幕は別の処理で使用中です。"};
        const saved = await store.get(key);
        const draft = saved === undefined;
        const data = draft ? await store.get([...key, 0]) : saved;
        if (data === undefined) return {message:"この端末に対応する字幕はありません。"};
        const problem = await textProblem(data);
        if (problem) return {message:problem + "。字幕は表示しません。"};
        const text = typeof data === "string" ? data : data?.text;
        if (typeof text !== "string") return {message:"字幕の形式を確認できません。"};
        return {text, draft};
      });
    } catch (e) {
      log("preview subtitles");
      return {message:"字幕を読み込めませんでした。"};
    }
  }
  function clearPreviewCues() {
    if (subtitleTrack) {
      subtitleTrack.onload = subtitleTrack.onerror = null;
      subtitleTrack.track.oncuechange = null;
      subtitleTrack.remove();
      subtitleTrack = null;
      URL.revokeObjectURL(subtitleUrl);
      subtitleUrl = null;
    }
    previewCues.replaceChildren();
    previewCues.scrollTop = 0;
    cueSearch.value = "";
    cueSearch.oninput = null;
    cueSearch.hidden = true;
    cueStatus.textContent = "";
    $("filePreviewSubtitles").hidden = true;
  }
  function attachPreviewCues(subtitles) {
    if (!subtitles) return;
    $("filePreviewSubtitles").hidden = false;
    if (subtitles.message) { cueStatus.textContent = subtitles.message; return; }
    cueStatus.textContent = "字幕を読み込んでいます…";
    const track = document.createElement("track");
    subtitleTrack = track;
    track.kind = "subtitles";
    track.srclang = "ja";
    track.label = subtitles.draft ? "日本語（下書き）" : "日本語";
    track.default = true;
    track.onerror = () => { cueStatus.textContent = "字幕を読み込めませんでした。"; };
    track.onload = () => {
      if (subtitleTrack !== track) return;
      const cues = Array.from(track.track.cues || []);
      if (!cues.length) { cueStatus.textContent = "表示できる字幕がありません。"; return; }
      const buttons = new Map();
      const label = subtitles.draft ? "字幕（下書き）" : "字幕";

      for (const cue of cues) {
        const button = document.createElement("button");
        const time = document.createElement("span");
        time.textContent = vttTime(cue.startTime * 1000).split(".")[0];
        button.append(time, document.createTextNode(cue.text));
        button.onclick = async () => {
          try {
            if (cue.startTime >= previewVideo.duration) throw new Error("out of range");
            previewVideo.currentTime = cue.startTime;
            await previewVideo.play();
          } catch {
            if (subtitleTrack === track) cueStatus.textContent = "この位置から再生できません。動画の再生ボタンをお試しください。";
          }
        };
        buttons.set(cue, button);
        previewCues.append(button);
      }
      let active = [];
      const highlight = () => {
        for (const cue of active) buttons.get(cue)?.removeAttribute("aria-current");
        active = Array.from(track.track.activeCues || []);
        for (const cue of active) buttons.get(cue)?.setAttribute("aria-current","true");
      };
      track.track.oncuechange = highlight;
      highlight();
      cueSearch.hidden = false;
      cueSearch.oninput = () => {
        const terms = searchTerms(cueSearch.value);
        let matches = 0;
        for (const [cue,button] of buttons) {
          button.hidden = !containsTerms(foldSearch(cue.text),terms);
          if (!button.hidden) matches++;
        }
        cueStatus.textContent = terms.length ? `${label}　${matches} / ${cues.length} 件` :
          `${label}　${cues.length} 件 ・ 発言を選ぶとその位置から再生します。`;
        previewCues.scrollTop = 0;
      };
      cueSearch.oninput();
    };
    subtitleUrl = URL.createObjectURL(new Blob([subtitles.text], {type:"text/vtt"}));
    track.src = subtitleUrl;
    previewVideo.append(track);
    track.track.mode = "showing";
  }

  const previewQuery = $("previewQuery");
  const previewPrev = $("previewPrev");
  const previewNext = $("previewNext");
  function setupTextSearch(source) {
    const text = $("filePreviewText");
    const status = $("previewMatches");
    const find = previewMatcher(source);
    let matches = [], current = 0;
    function show(index) {
      current = (index + matches.length) % matches.length;
      const [start,end] = matches[current];
      const mark = document.createElement("mark");
      mark.textContent = source.slice(start,end);
      text.replaceChildren(source.slice(0,start),mark,source.slice(end));
      mark.scrollIntoView({block:"center",inline:"nearest"});
      status.textContent = (current+1) + " / " + matches.length + " 件";
    }
    previewQuery.oninput = () => {
      const query = previewQuery.value.trim();
      matches = find(query);
      previewPrev.disabled = previewNext.disabled = matches.length < 2;
      if (matches.length) return show(0);
      text.textContent = source;
      text.scrollTop = 0;
      status.textContent = query ? "0 件" : "";
    };
    previewPrev.onclick = () => show(current-1);
    previewNext.onclick = () => show(current+1);
    previewQuery.onkeydown = event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      if (matches.length) show(current + (event.shiftKey ? -1 : 1));
    };
    $("previewFind").hidden = false;
  }
  function releasePreview() {
    $("previewFind").hidden = true;
    previewQuery.value = $("previewMatches").textContent = "";
    previewPrev.disabled = previewNext.disabled = true;
    previewQuery.oninput = previewQuery.onkeydown = previewPrev.onclick = previewNext.onclick = null;
    clearPreviewCues();
    if (previewUrl) {
      previewVideo.onerror = null;
      previewVideo.pause();
      previewVideo.removeAttribute("src");
      previewVideo.load();
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
    $("filePreviewText").textContent = "";
  }
  $("filePreviewClose").onclick = () => previewDialog.close();
  previewDialog.onclose = () => { if (!previewDialog.open) releasePreview(); };
  window.addEventListener("pagehide", () => {
    if (previewDialog.open) previewDialog.close();
    releasePreview();
  });
  function previewPending(item, data, subtitles) {
    releasePreview();
    const isText = typeof data === "string";
    const text = $("filePreviewText");
    const message = $("filePreviewMessage");
    $("filePreviewTitle").textContent = item.key[2] + (item.partial ? isText ? "（下書き）" : "（未完了）" : "");
    $("filePreviewInfo").textContent = item.identity + " ・ " + pendingSize(item.bytes);
    message.textContent = item.partial && !isText ? "録画が途中で終了したため、再生や早送りができない場合があります。" : "";
    previewVideo.hidden = isText;
    text.hidden = !isText;
    if (isText) {
      text.textContent = data;
      setupTextSearch(data);
    } else {
      previewUrl = URL.createObjectURL(data);
      previewVideo.onerror = () => {
        message.textContent = "この動画を再生できません。閉じてからダウンロードして確認してください。";
      };
      previewVideo.src = previewUrl;
      attachPreviewCues(subtitles);
    }
    previewDialog.showModal();
    text.scrollTop = 0;
    rescueStatus.textContent = "";
  }

  return { localSubtitles, previewPending };
}
