// 作業日記の試験。Worker の本体（src/index.ts）を直接呼び、Access の公開鍵配信と OpenAI を模擬する
import assert from "node:assert/strict";
import { test } from "node:test";
import { accessEnv, accessHeaders } from "./access-fixture.mjs";
import worker from "../src/index.ts";


const conversation = (count, length) =>
  Array.from({ length: count }, (_, i) => ({ who: i % 2 ? "ai" : "you", time: "10:00:00", text: `#${i} `.padEnd(length, "設") }));

async function makeDiary(transcript, reply = { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "日記" }] }] }) {
  let sent;
  const env = {
    ...accessEnv,
    OPENAI: {
      fetch: async (_url, init) => {
        sent = JSON.parse(init.body);
        return Response.json(reply);
      },
    },
  };
  const res = await worker.fetch(
    new Request("https://coach.test/api/diary", {
      method: "POST",
      headers: { Origin: "https://coach.test", ...accessHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ transcript }),
    }),
    env
  );
  return { status: res.status, body: await res.json(), input: sent?.input ?? "" };
}

test("短い会話は、省略せずにすべて渡す", async () => {
  const { status, input } = await makeDiary(conversation(3, 20));
  assert.equal(status, 200);
  assert.match(input, /#0 [^]*#1 [^]*#2 /);
  assert.doesNotMatch(input, /省略/);
});

test("ページが送る最大の会話（400 件 × 600 字）を受け付け、新しい側を順番どおりに残す", async () => {
  const { status, input } = await makeDiary(conversation(400, 600));
  assert.equal(status, 200);
  const ids = [...input.matchAll(/#(\d+) /g)].map((m) => Number(m[1]));
  assert.equal(ids.at(-1), 399);
  assert.ok(ids[0] > 0);
  assert.deepEqual(ids, ids.map((_, i) => ids[0] + i));
  assert.match(input, /はじめのほうは省略/);
});

test("会話がなければ断る", async () => {
  assert.equal((await makeDiary([])).status, 400);
});

test("途中で切れた日記を、完成した日記と区別して返す", async () => {
  assert.equal((await makeDiary(conversation(3, 20))).body.incomplete, false);
  const cut = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
  const partial = await makeDiary(conversation(3, 20), { ...cut, output: [{ type: "message", content: [{ type: "output_text", text: "書きかけ" }] }] });
  assert.equal(partial.status, 200);
  assert.deepEqual([partial.body.diary, partial.body.incomplete], ["書きかけ", true]);
  const empty = await makeDiary(conversation(3, 20), { ...cut, output: [] });
  assert.equal(empty.status, 502);
  assert.match(empty.body.error, /出力の上限/);
});

import { diaryParts } from "../../public/diary.mjs";
import { buildDiaryRequest } from "../../shared/session-config.mjs";
import { openPage, until } from "./fake-browser.mjs";

test("400件と文字数の境界でも発言の順序を保ち、目印だけの部を送らない",()=>{
  const rows=conversation(800,15);
  const mark={who:"note",text:"★ 目印 1",time:"10:00:00"};
  assert.deepEqual(diaryParts([...rows,mark]).map(p=>p.length),[400,400]);
  rows.push({...rows[0],text:"あ".repeat(599)+"😀"+"続".repeat(48000)});
  const parts=diaryParts(rows);
  assert.equal(parts.flat().map(r=>r.text).join(""),rows.map(r=>r.text).join(""));
  for(const part of parts) {
    assert.ok(part.every(r=>r.text.isWellFormed()));
    assert.doesNotMatch(buildDiaryRequest({transcript:part}).payload.input,/省略/);
  }
});

test("分割日記の確認取消・停止・再開で完了分の再送や部分保存をしない",async()=>{
  const p=await openPage();
  await p.start();
  p.say("設".repeat(27000));
  p.$("bookmark").click();
  await p.finish();
  p.window.confirm=()=>false;
  await p.$("makeDiary").onclick();
  assert.equal(p.st.diaries.length,0);
  p.window.confirm=()=>true;
  let release;
  p.st.diaryHold=new Promise(resolve=>release=resolve);
  const job=p.$("makeDiary").onclick();
  assert.ok(await until(()=>p.st.diaries.length===1,1000));
  p.$("stopDiary").click();
  release();
  await job;
  const saved=()=>p.st.puts.find(f=>f.name.endsWith("/diary.md"));
  assert.equal(saved(),undefined);
  p.st.diaryReply={diary:"後半"};
  await p.$("makeDiary").onclick();
  assert.equal(p.st.diaries.length,2);
  assert.match(saved().body,/第1部.*日記.*第2部.*後半.*## 目印.*★ 目印 1/s);
});

test("出力が途中で切れた部だけ再試行し、同じ日記の再保存でAIを呼ばない",async()=>{
  const p=await openPage();
  await p.start();
  p.say("書".repeat(27500));
  await p.finish();
  p.window.confirm=()=>true;
  p.st.diaryReply={diary:"未完",incomplete:true};
  const first=p.$("makeDiary").onclick();
  await first;
  p.st.diaryReply={diary:"完成"};
  await p.$("makeDiary").onclick();
  assert.equal(p.st.diaries.length,4);
  await p.$("makeDiary").onclick();
  assert.equal(p.st.diaries.length,4);
});
