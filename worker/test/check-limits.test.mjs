import test from "node:test";
import assert from "node:assert/strict";
import {checkLimits} from "../check-limits.mjs";

const db=[{binding:"DB",database_id:"12345678-1234-1234-1234-123456789abc"}];
const config=vars=>JSON.stringify({vars:{REQUIRE_D1:"true",...vars},d1_databases:db});

test("D1 の任意・必須・設定漏れを区別して厳格モードで停止する",()=>{
  assert.equal(checkLimits("{}").warnings.length,1);
  assert.equal(checkLimits("{}").errors.length,0);
  assert.ok(checkLimits("{}",true).errors.length);
  assert.ok(checkLimits('{"vars":{"REQUIRE_D1":"true"}}').errors.length);
  assert.ok(checkLimits(config({REQUIRE_D1:"false"}),true).errors.length);
  assert.equal(checkLimits(config({}),true).errors.length,0);
  assert.ok(checkLimits(config({}).replace(db[0].database_id,"<database_id>")).errors.length);
});

test("コメント、URL、末尾カンマを扱い、無効な設定と上限なしを検知する",()=>{
  const source='{/*設定*/ "example":"https://a.test/,}", // URL\n "vars":{"LIMIT_SCOPE":"global",},}';
  assert.match(checkLimits(source).summary,/全員共通/);
  assert.ok(checkLimits("{").errors.length);
  for (const vars of [{REQUIRE_D1:true},{LIMIT_SCOPE:"all"},{DAILY_MAX_AI:"-1"},{DAILY_MAX_SESSIONS:""},{DAILY_MAX_MINUTES:"oops"}])
    assert.ok(checkLimits(config(vars)).errors.length);
  assert.equal(checkLimits(config({DAILY_MAX_AI:"0"})).warnings.length,1);
  assert.ok(checkLimits(config({DAILY_MAX_AI:"0"}),true).errors.length);
});
