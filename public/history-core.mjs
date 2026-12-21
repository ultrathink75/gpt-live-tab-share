import {foldSearch,searchTerms,containsTerms} from "./search-text.mjs";
export { createHistoryWriter } from "./history-writer.mjs";
export { createHistoryReader } from "./history-reader.mjs";
export { createHistorySearch } from "./history-search.mjs";
export { historyDrafts } from "./history-drafts.mjs";

export function parseVtt(text) {
  const seconds = s => s.split(":").reduce((n, part) => 60*n + Number(part), 0);
  const cues = [];
  for (const block of text.replace(/\r/g, "").split(/\n\n+/)) {
    const match = block.match(/^(\d+:\d\d:\d\d\.\d+) --> (\d+:\d\d:\d\d\.\d+)\n([\s\S]+)/m);
    if (match) cues.push({ time: match[1].split(".")[0], start: seconds(match[1]), end: seconds(match[2]), text: match[3].trim() });
  }
  return cues;
}

export function excerpt(text, max) {
  if (text.length <= max) return text;
  const n = Math.floor((max - 10) / 2);
  return text.slice(0, n) + "\n…中略…\n" + text.slice(-n);
}

// 日本語の分かち書きがなくても近い箇所を選べるよう2文字ずつ比較する。
// 「した」「どう」などはどの記録にもあるので、漢字・カタカナ・英数字の語を優先し、ないときだけほかの2文字を使う。
function keywords(question) {
  const q = foldSearch(question);
  const pairs = s => { const c = Array.from(s); return c.slice(1).map((x, i) => c[i] + x); };
  const strong = [...(q.match(/[a-z0-9]{2,}/g) ?? []), ...(q.match(/[\p{Script=Han}ァ-ヶー]{2,}/gu) ?? []).flatMap(pairs)];
  if (strong.length) return { words: [...new Set(strong)], strong: true };
  const runs = q.match(/[\p{L}\p{N}ー]+/gu) ?? [];
  const all = runs.flatMap(s => s.length > 1 ? pairs(s) : [s]);
  const mixed = all.filter(w => !/^[ぁ-ん]+$/.test(w));
  return { words: [...new Set(mixed.length ? mixed : all)], strong: false };
}
// 一致しない記録と、いちばん近い記録に比べて一致がわずかな記録は返さない（質問と関係のない内容を送らないため）。
export function rank(items, question) {
  const { words, strong } = keywords(question);
  const ranked = items.map(item => {
    const text = [item.title, item.project, item.diary, item.transcript, item.manual].join("\n");
    let best = "", highest = -1;
    for (let i = 0; i < text.length; i += 3200) {
      const part = text.slice(i, i + 4000);
      const normalized = foldSearch(part).replace(/\s/g, "");
      const score = words.reduce((sum, w) => sum + Number(normalized.includes(w)), 0);
      if (score > highest) { highest = score; best = part; }
    }
    return { item, score: highest, text: best };
  }).sort((a,b) => b.score - a.score);
  const least = (ranked[0]?.score ?? 0) / (strong ? 4 : 2);
  return ranked.filter(r => r.score > least).slice(0, 8);
}

export function manualHtml(title, text, shots) {
  const escape = s => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const unused = new Set(shots);
  function picture(shot) {
    if (!unused.delete(shot) || !/^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(shot.data)) return "";
    return `<figure><img alt="操作画面" src="${shot.data}"><figcaption>${escape(shot.label)}</figcaption></figure>`;
  }
  const content = text.split("\n").map(line => {
    const shot = shots.find(s => line.trim() === s.marker);
    if (shot) return picture(shot);
    const tag = /^#{1,3} /.test(line) ? "h2" : "p";
    return `<${tag}>${escape(line.replace(/^#{1,3} /, ""))}</${tag}>`;
  });
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title>
<style>body{max-width:850px;margin:5% auto;padding:0 4%;font:16px/1.8 system-ui;color:#19343d;overflow-wrap:anywhere}h1{border-bottom:3px solid #08745f}figure{margin:1em 0;break-inside:avoid}img{max-width:100%}figcaption{color:#49606b}p{white-space:pre-wrap}</style>
<h1>${escape(title)}</h1>${content.join("")}${[...unused].map(picture).join("")}</html>`;
}

// 会話フォルダの暦日を使う。週の境界は端末の夏時間に左右されないよう UTC で計算。
export function reportRange(date,kind) {
  const day=new Date(date+"T00:00:00Z");
  if (!Number.isFinite(+day)) throw new Error("対象日を選んでください。");
  if (kind==="weekly") day.setUTCDate(day.getUTCDate()-(day.getUTCDay()+6)%7);
  const from=day.toISOString().slice(0,10);
  if (kind==="weekly") day.setUTCDate(day.getUTCDate()+6);
  return [from,day.toISOString().slice(0,10)];
}

export { library, quotaMessage, planDiary, diaryMarkdown } from "./work-library.mjs";
export { historyBackup } from "./history-backup.mjs";

// 2文字単位の転置索引。32件ごとに候補のビットをまとめ、衝突は元の文字列で照合する。
// 編集前のビットは再読込まで残しても候補が増えるだけで、検索漏れにはならない。
export function searchIndex() {
  const records=new WeakMap();
  let sequence=0,block;
  const slot=(text,i)=>(text.charCodeAt(i)*131+text.charCodeAt(i+1))&4095;
  return (items,query)=>{
    // 共通の接頭語に偏らないよう先頭・中央・末尾の候補を絞り込む。
    const terms=searchTerms(query);
    query=terms.join(" ");
    const keys=[];
    for (const word of terms) {
      if (word.length>=2) keys.push(slot(word,0));
      if (word.length>2) keys.push(slot(word,word.length-2));
      if (word.length>4) keys.push(slot(word,(word.length-2)>>1));
    }
    return items.filter(item=>{
      let record=records.get(item);
      if(!record) {
        if(sequence%32===0) block=new Uint32Array(4096);
        record={block,bit:1<<(sequence++%32)};
        records.set(item,record);
      }
      const fields=[item.title,item.project,item.date,item.transcript,item.diary,item.manual];
      if(!record.fields || fields.some((value,i)=>value!==record.fields[i])) {
        record.fields=fields;
        record.query=undefined;
        record.text=foldSearch(fields.join("\n"));
        for(let i=0;i+1<record.text.length;i++) record.block[slot(record.text,i)]|=record.bit;
      }
      if (query===record.query) return record.hit;
      // 前回一致しなかった本文は、検索語を伸ばしても一致しない。
      const excluded=terms.length===1 && record.hit===false && record.query!==undefined && query.startsWith(record.query);
      record.query=query;
      record.hit=!excluded && keys.every(key=>(record.block[key]&record.bit)!==0) && containsTerms(record.text,terms);
      return record.hit;
    });
  };
}
