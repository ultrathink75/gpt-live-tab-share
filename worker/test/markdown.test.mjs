import {test} from "node:test";
import assert from "node:assert/strict";
import {Window} from "happy-dom";
import {renderMarkdown} from "../../public/markdown.mjs";

test("Markdown は見出し、強調、手順、TODO を構造化し、入力中の HTML や外部画像を実行しない",()=>{
  const root=new Window().document.createElement("div");
  renderMarkdown(root,"# 日記\n**完了**\n3. 手順\n- [x] 調査\n- [ ] 確認\n<img src=x>\n![画像](https://example.test)\n<script>alert(1)</script>");
  assert.equal(root.querySelector("h3").textContent,"日記");
  assert.equal(root.querySelector("strong").textContent,"完了");
  assert.equal(root.querySelector("ol").start,3);
  assert.deepEqual([...root.querySelectorAll("input")].map(x=>[x.checked,x.disabled]),[[true,true],[false,true]]);
  assert.equal(root.querySelector("script,img,a"),null);
  assert.match(root.textContent,/<img src=x>/);
});
test("手順書の画像は取り込んだ JPEG だけを表示し、重複を省く",()=>{
  const root=new Window().document.createElement("div");
  renderMarkdown(root,"[画像1]\n[画像1]\n[画像2]",[
    {marker:"[画像1]",src:"data:image/jpeg;base64,AAAA",label:"画面の説明"},
    {marker:"[画像2]",src:"https://example.test/img",label:"外部"}
  ]);
  assert.equal(root.querySelectorAll("img").length,1);
  assert.equal(root.querySelector("img").alt,"画面の説明");
  renderMarkdown(root,"書き直し");
  assert.equal(root.querySelectorAll("img").length,0);
});
