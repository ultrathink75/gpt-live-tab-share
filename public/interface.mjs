import {foldSearch,searchTerms,containsTerms} from "./search-text.mjs";
import {renderMarkdown} from "./markdown.mjs";

const $=id=>document.getElementById(id);
const root=document.documentElement;
const studio=!!$("stageWrap"), historyPage=!!$("historyLocations");
function element(tag,text,attrs={}) {
  const node=document.createElement(tag);
  if(text) node.textContent=text;
  for(const [name,value] of Object.entries(attrs)) node.setAttribute(name,value);
  return node;
}
function jump(id) {
  const target=$(id);
  if(!target || target.closest("[hidden],[inert]")) return;
  for(let parent=target;parent;parent=parent.parentElement) {
    if(parent.localName==="details") parent.open=true;
  }
  const focus=target.localName==="details"?target.querySelector("summary"):target;
  if(focus.tabIndex<0) focus.tabIndex=-1;
  focus.focus({preventScroll:true});
  target.scrollIntoView({block:"start"});
}
for(const button of document.querySelectorAll("[data-jump]")) {
  button.setAttribute("aria-controls",button.dataset.jump);
  button.onclick=()=>jump(button.dataset.jump);
}
if(historyPage && location.hash==="#continue") {
  $("historyGuide").textContent="前回の記録をPCかR2から開き、「この作業の続きを相談する」を押してください。送信前に内容を編集できます。";
  $("intro").querySelector("h2").textContent="前回の作業を続ける";
  $("handoff").classList.add("primary");
}

const modal=element("dialog",null,{id:"displayDialog","aria-labelledby":"displayTitle"});
const close=element("button","閉じる",{autofocus:""});
close.onclick=()=>modal.close();
const title=element("div",null,{class:"dialogHeading"});
title.append(element("h2","表示設定",{id:"displayTitle"}),close);
modal.append(title);
document.body.append(modal);
$("appearance").onclick=()=>modal.showModal();
function preference(key,label,choices) {
  const select=element("select",null,{id:key});
  for(const [value,name] of Object.entries(choices)) select.add(new Option(name,value));
  const storage="coach-ui-"+key;
  const apply=value=>{
    select.value=Object.hasOwn(choices,value)?value:Object.keys(choices)[0];
    root.dataset[key]=select.value;
  };
  let initial;
  try {initial=localStorage.getItem(storage);} catch {}
  apply(initial);
  select.onchange=()=>{
    apply(select.value);
    try {localStorage.setItem(storage,select.value);} catch {}
  };
  window.addEventListener("storage",event=>{if(event.key===storage) apply(event.newValue);});
  const row=element("label",label);
  row.append(select);
  modal.append(row);
}
preference("theme","配色",{system:"OSに合わせる",light:"ライト",dark:"ダーク"});
preference("scale","文字の大きさ",{default:"標準",large:"大きめ",larger:"さらに大きく"});
const shortcuts=studio?
  [["S","セッション設定","settings"],["T","文字起こし","transcript"],["M","マイクのミュート切替","mute",true],["B","目印を付ける","bookmark",true]]:
  historyPage?[["F","履歴の絞り込み","keyword"],["R","日報・週報","reports"],["L","端末の控え","libraryPanel"]]:[];
if(shortcuts.length) {
  modal.append(element("h3","キーボード操作"),element("p","入力中は無効です。ダイアログは Esc で閉じられます。"));
  for(const [key,label,id] of shortcuts) {
    $(id).setAttribute("aria-keyshortcuts","Alt+Shift+"+key);
    const row=element("div",label,{class:"keyLine"});
    row.append(element("kbd","Alt + Shift + "+key));modal.append(row);
  }
  document.addEventListener("keydown",e=>{
    if(!e.altKey || !e.shiftKey || e.metaKey || e.ctrlKey || e.defaultPrevented || e.repeat || e.isComposing ||
      e.target.isContentEditable || e.target.closest?.("textarea,input,select") || document.querySelector("dialog[open],#previewFrame[data-size=max]")) return;
    const match=shortcuts.find(([key])=>e.code==="Key"+key);
    if(!match) return;
    const [,,id,click]=match;
    if($(id).disabled || !$(id).getClientRects().length) return;
    e.preventDefault();
    if(click) $(id).click(); else jump(id);
  });
}
function attachPreview(id) {
  const source=$(id);
  if(!source) return;
  const editable=source.localName==="textarea";
  const bar=element("div",null,{class:"formatBar",role:"group","aria-label":"Markdown の表示"});
  const view=element("div",null,{class:"formatted",id:id+"Formatted",tabindex:"0",role:"region","aria-label":"本文のプレビュー"});
  const raw=element("button",editable?"編集":"原文",{"aria-controls":id});
  const preview=element("button","プレビュー",{"aria-controls":view.id});
  bar.append(raw,preview);
  source.before(bar);
  source.after(view);
  let active=!editable;
  function update(){
    const hidden=source.hidden;
    bar.hidden=hidden;
    view.hidden=hidden || !active;
    source.classList.toggle("previewSource",active);
    raw.setAttribute("aria-pressed",String(!active));
    preview.setAttribute("aria-pressed",String(active));
    if(!view.hidden) {
      const shots=id==="manual"?[...$("shots").querySelectorAll("img")].map(img=>({
        marker:img.alt,src:img.src,label:img.parentNode.querySelector("input")?.value
      })):[];
      renderMarkdown(view,editable?source.value:source.textContent,shots);
    } else view.replaceChildren();
  }
  raw.onclick=()=>{active=false;update();if(editable) source.focus();};
  preview.onclick=()=>{active=true;update();};
  new MutationObserver(update).observe(source,{childList:true,subtree:true,attributes:true,attributeFilter:["hidden"]});
  if(editable) {
    source.addEventListener("input",update);
    // AI生成や記録の切替によるプログラムからの更新も反映する。
    source.addEventListener("documentchange",update);
  }
  if(id==="manual") {
    new MutationObserver(update).observe($("shots"),{childList:true});
    $("shots").addEventListener("input",update);
  }
  update();
}
for(const id of ["diaryText","diary","manual","reportText","workText"]) attachPreview(id);

// 表示中の発言だけを検索する。書き出し用テキストには触れない。
function setupSpeechSearch() {
  const input=$("speechQuery"), log=$("transcript"), count=$("speechCount");
  let matches=[], selected=null, pending;
  const observer=new MutationObserver(()=>{
    if(!pending) pending=setTimeout(()=>refresh(false),160);
  });
  function show(index,scroll) {
    selected?.classList.remove("speechMatch");
    selected=matches[index];
    selected?.classList.add("speechMatch");
    const label=matches.length ? (index+1)+" / "+matches.length : input.value.trim() ? "0 件" : "";
    if(count.textContent!==label) count.textContent=label;
    $("prevSpeech").disabled=$("nextSpeech").disabled=!matches.length;
    if(scroll && selected) {
      const offset=selected.getBoundingClientRect().top-log.getBoundingClientRect().top;
      log.scrollTop+=offset-Math.max(0,(log.clientHeight-selected.offsetHeight)/2);
    }
  }
  function refresh(reset) {
    clearTimeout(pending);
    pending=null;
    observer.disconnect();
    const terms=searchTerms(input.value);
    matches=terms.length ? [...log.querySelectorAll(".bubble")].filter(el=>containsTerms(foldSearch(el.lastChild.textContent),terms)) : [];
    if(terms.length) observer.observe(log,{subtree:true,childList:true,characterData:true});
    const index=reset ? -1 : matches.indexOf(selected);
    show(Math.max(0,index),index<0);
  }
  function move(step) {
    if(matches.length) show((matches.indexOf(selected)+step+matches.length)%matches.length,true);
  }
  input.oninput=()=>refresh(true);
  input.onkeydown=event=>{
    if(event.isComposing) return;
    if(event.key==="Enter") { event.preventDefault(); move(event.shiftKey ? -1 : 1); }
    if(event.key==="Escape") { event.preventDefault(); input.value=""; refresh(true); }
  };
  $("prevSpeech").onclick=()=>move(-1);
  $("nextSpeech").onclick=()=>move(1);
  $("latestSpeech").onclick=()=>{
    input.value="";
    refresh(true);
    log.scrollTop=log.scrollHeight;
  };
}
if(studio) setupSpeechSearch();
