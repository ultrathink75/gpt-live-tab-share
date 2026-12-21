export const foldSearch = value => value.normalize("NFKC").toLowerCase();
export function searchTerms(query) {
  return [...new Set(foldSearch(query).trim().split(/\s+/u).filter(Boolean))];
}
export const containsTerms = (text, terms) => terms.every(term => text.includes(term));

// 正規化で文字数が変わる場合も、表示範囲は元の書記素単位で返す。
export function previewMatcher(source) {
  const body = foldSearch(source);
  let boundaries;
  function ranges() {
    if (boundaries) return boundaries;
    // 正規化した位置から原文の UTF-16 オフセットを引く。
    const offsets = new Uint32Array(body.length+1);
    let pos = 0;
    for (const {segment,index} of new Intl.Segmenter("ja").segment(source)) {
      const length = foldSearch(segment).length;
      offsets.fill(index,pos,pos+length);
      pos+=length;
    }
    offsets[body.length]=source.length;
    return boundaries = offsets;
  }
  return query => {
    const terms=searchTerms(query);
    if (!terms.length || !containsTerms(body,terms)) return [];
    const matches=[];
    const offsets=ranges();
    for (const term of terms) {
      for (let i=body.indexOf(term);i!==-1;i=body.indexOf(term,i+term.length)) {
        let end=i+term.length;
        while (end<body.length && offsets[end]===offsets[end-1]) end++;
        matches.push([offsets[i],offsets[end]]);
      }
    }
    matches.sort((a,b)=>a[0]-b[0] || b[1]-a[1]);
    return matches.filter((pair,i)=>!i || pair[0]!==matches[i-1][0]);
  };
}
