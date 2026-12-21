// テスト専用の鍵で署名し、Cloudflare の公開鍵配信だけを模擬する。
import { generateKeyPairSync, sign } from "node:crypto";
import { mock } from "node:test";
import assert from "node:assert/strict";

export const accessEnv = { ACCESS_TEAM_DOMAIN: "team.test", ACCESS_AUD: "coach" };
const issuer = "https://" + accessEnv.ACCESS_TEAM_DOMAIN;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = "test-key";
const jwk = { ...publicKey.export({ format: "jwk" }), kid };
mock.method(globalThis, "fetch", async url => {
  assert.equal(url, issuer + "/cdn-cgi/access/certs");
  return Response.json({ keys: [jwk] });
});

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
export function accessHeaders(claims = {}) {
  const payload = { iss: issuer, aud: [accessEnv.ACCESS_AUD], exp: Math.floor(Date.now() / 1000) + 600, ...claims };
  const data = encode({ alg: "RS256", kid }) + "." + encode(payload);
  const signature = sign("sha256", Buffer.from(data), privateKey).toString("base64url");
  return { "Cf-Access-Jwt-Assertion": data + "." + signature };
}
