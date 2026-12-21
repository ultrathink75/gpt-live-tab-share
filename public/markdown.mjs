// 記録は信頼できないテキストとして扱う。HTMLや外部リンク・外部画像を読み込まない。
export function renderMarkdown(root,source,shots=[]) {
  const doc=root.ownerDocument;
  function el(tag,text) {
    const node=doc.createElement(tag);
    if (text!=null) node.textContent=text;
    return node;
  }
  function inline(node,text) {
    for (const part of text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)) {
      if (part.startsWith("**") && part.endsWith("**") && part.length>4) node.append(el("strong",part.slice(2,-2)));
      else if (part.startsWith("`") && part.endsWith("`") && part.length>2) node.append(el("code",part.slice(1,-1)));
      else node.append(part);
    }
  }
  const fragment=doc.createDocumentFragment();
  let list,code;
  const unused=new Set(shots);
  function picture(shot) {
    if(!unused.delete(shot) || !/^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(shot.src)) return;
    const figure=el("figure");
    const image=el("img");
    image.alt=shot.label || shot.marker;
    image.src=shot.src;
    figure.append(image,el("figcaption",shot.label));
    fragment.append(figure);
  }
  for (const line of source.replaceAll("\r","").split("\n")) {
    if (line.startsWith("```")) {
      list=null;
      if(code) code=null;
      else {code=el("pre");fragment.append(code);}
      continue;
    }
    if(code) {code.append(line+"\n");continue;}
    const bullet=line.match(/^\s*([-*+]|\d+[.)])\s+(.*)/);
    if(bullet) {
      const ordered=/^\d/.test(bullet[1]);
      const tag=ordered?"ol":"ul";
      if(list?.localName!==tag) {
        list=el(tag);
        if(ordered) list.start=parseInt(bullet[1],10);
        fragment.append(list);
      }
      const li=el("li");
      const task=bullet[2].match(/^\[([ xX])\]\s+(.*)/);
      if(task) {
        const box=el("input");
        box.type="checkbox";box.checked=task[1]!==" ";box.disabled=true;
        const label=el("label");label.append(box);inline(label,task[2]);li.append(label);
      } else inline(li,bullet[2]);
      list.append(li);
      continue;
    }
    list=null;
    if(!line.trim()) continue;
    const shot=shots.find(s=>s.marker===line.trim());
    if(shot) {picture(shot);continue;}
    if(/^---+$/.test(line)) {fragment.append(el("hr"));continue;}
    const heading=line.match(/^(#{1,6})\s+(.*)/);
    const node=el(heading?"h"+Math.min(6,heading[1].length+2):line.startsWith("> ")?"blockquote":"p");
    inline(node,heading?heading[2]:line.replace(/^> /,""));
    fragment.append(node);
  }
  for(const shot of unused) picture(shot);
  if(!fragment.childNodes.length) fragment.append(el("p","プレビューする本文がありません。"));
  root.replaceChildren(fragment);
}
