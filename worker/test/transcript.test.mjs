import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { createTranscript } from "../../public/transcript.mjs";

test("再接続では発言を引き継ぎ、新しい会話を始めても前の録画の字幕を作れる", t => {
  const window = new Window();
  t.after(() => window.close());
  const { document } = window;
  const ui = {};
  for (const id of ["transcript", "saveText", "makeDiary", "caption", "miniCaption"]) {
    ui[id] = document.createElement("div");
  }
  let session = { version: 0 };
  const transcript = createTranscript({ document, Date, setTimeout }, {
    ui, fmtTime: date => date.toISOString(), pad2: n => String(n).padStart(2, "0"),
    getSession: () => session, onSpoken() {}, onSpeech() {}
  });
  transcript.beginSession();
  transcript.addDelta("you", "前の", 0, 100);
  transcript.addDelta("you", "会話", 100, 200);
  transcript.resetSpeakers();
  transcript.addNote("再接続");
  transcript.addDelta("you", "続き", 0, 100);
  const history = () => transcript.recordsForServer({ maxItems: 40, maxChars: 500 }).map(r => r.text);
  assert.deepEqual(history(), ["前の会話", "続き"]);
  const recording = { records: transcript.records, startedAt: +transcript.records[0].at, endedAt: Date.now() };
  session = { version: 0 };
  transcript.beginSession();
  transcript.addDelta("you", "新しい会話", 0, 100);
  assert.deepEqual(history(), ["新しい会話"]);
  const subtitles = transcript.buildVtt(recording);
  assert.match(subtitles, /前の会話/);
  assert.match(subtitles, /続き/);
  assert.doesNotMatch(subtitles, /再接続|新しい会話/);
});
