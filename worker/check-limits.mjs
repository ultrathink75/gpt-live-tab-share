// ローカルの既定環境だけを点検する。認証設定や ID は出力しない。
import {readFileSync} from "node:fs";


export function checkLimits(source, strict=false) {
  let config;
  try {
    // 引用符内の URL、エスケープ、カンマを保持してコメントと末尾カンマだけを除く。
    const json=source.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
      token=>token.startsWith("/") ? " " : token);
    config=JSON.parse(json.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g,token=>token==="," ? "" : token));
  } catch { return {errors:["wrangler.jsonc を解析できません。"],warnings:[],summary:""}; }
  if(!config || typeof config!=="object" || Array.isArray(config))
    return {errors:["wrangler.jsonc を解析できません。"], warnings:[], summary:""};
  const vars=config.vars ?? {};
  const errors=[], warnings=[];
  const required=vars.REQUIRE_D1 ?? "false";
  if(!["true","false"].includes(required)) errors.push('REQUIRE_D1 は文字列 "true" または "false" を指定してください。');
  const scope=vars.LIMIT_SCOPE ?? "user";
  if(!["user","global"].includes(scope)) errors.push("LIMIT_SCOPE は user または global を指定してください。");
  const bindings=config.d1_databases;
  const db=Array.isArray(bindings) && bindings.find(entry=>entry?.binding==="DB");
  if(!db) (strict || required==="true" ? errors : warnings).push(required==="true"
    ? "DB がなく、新規会話と AI 処理が停止します。"
    : "DB がなく、日次上限と利用記録は無効です。");
  else if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(db.database_id))
    errors.push("DB の database_id を確認してください。");
  if(required==="false" && (strict || db)) (strict ? errors : warnings).push("DB の設定漏れによる無制限の利用を防ぐには REQUIRE_D1 を true にしてください。");
  const values=[];
  for(const [key,fallback,label,unit] of [
    ["DAILY_MAX_MINUTES",60,"通話","分"],["DAILY_MAX_SESSIONS",20,"会話","回"],["DAILY_MAX_AI",30,"履歴 AI・日記","回"]
  ]) {
    const value=vars[key]===undefined ? fallback : vars[key];
    if(!["string","number"].includes(typeof value) || !/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
      errors.push(key+" には 0 以上の整数を指定してください。");
      continue;
    }
    if(!Number(value)) (strict ? errors : warnings).push(key+" が 0 のため上限なしです。");
    values.push(label+" "+(Number(value) ? Number(value)+unit : "上限なし"));
  }
  return {errors,warnings,summary:"設定値（"+(scope==="global"?"全員共通":"利用者ごと")+"） "+values.join(" / ")};
}

if(import.meta.main) {
  const args=process.argv.slice(2);
  if(args.length>1 || (args.length && args[0]!=="--strict")) throw new Error("指定できるオプションは --strict のみです。");
  const result=checkLimits(readFileSync(new URL("./wrangler.jsonc",import.meta.url),"utf8"),args.includes("--strict"));
  console.log("ローカルの既定環境のみを点検します。本番の接続確認は行いません。");
  if(result.summary) console.log(result.summary);
  for(const warning of result.warnings) console.warn("注意　"+warning);
  for(const error of result.errors) console.error("要修正　"+error);
  if(result.errors.length) process.exitCode=1;
  else if(!result.warnings.length) console.log("日次上限の設定チェックに合格しました。");
}
