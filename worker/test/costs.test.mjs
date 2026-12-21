import {test} from "node:test";
import assert from "node:assert/strict";
import {createModeMeter,estimate,monthly,costCsv} from "../../public/costs.mjs";

test("モードの切替と日付境界を反映し、長い停止と未通知の時間は計上しない",()=>{
  const meter=createModeMeter(30);
  meter.add(12500,"audio");
  meter.add(21500,"video");
  meter.add(8000,"standby");
  assert.deepEqual(meter.snapshot(18),[13,5,0,0,0,0]);
  assert.deepEqual(meter.snapshot(42),[13,17,0,0,4,8]);
  meter.add(125000,"video");
  meter.add(1000,"audio");
  assert.deepEqual(meter.snapshot(168),[13,17,0,1,4,8]);
});

test("12暦月のグラフとCSVの計算で、月内の端数を維持し、未分類の秒数を分ける",()=>{
  const days=[1,2].map(n=>({day:"2027-01-0"+n,audio:1,video:1,standby:1,seconds:4,sessions:1}));
  const rows=monthly({today:"2027-01-03",days});
  assert.equal(rows.length,12);
  assert.equal(rows.at(-1).day,"2026-02");
  assert.equal(estimate(rows[0]),28/6000);
  assert.match(costCsv(rows),/2027-01,2,8,2,2,2,2,0.004667/);
});
