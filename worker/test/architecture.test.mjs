import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("各画面から配信するモジュールをすべて読み込め、循環参照がない", async () => {
  const dir = fileURLToPath(new URL("../../public/", import.meta.url));
  const scripts = readdirSync(dir).filter(name => /\.m?js$/.test(name));
  const entryPoints = new Set();
  for (const page of readdirSync(dir).filter(name => name.endsWith(".html"))) {
    const html = readFileSync(new URL("../../public/" + page, import.meta.url), "utf8");
    const entries=[...html.matchAll(/<script type="module" src="\/([^"]+)"/g)];
    assert.ok(entries.length, page);
    for (const [,name] of entries) entryPoints.add(name);
  }
  // 配信時のビルドは不要。テスト内だけで import と再エクスポートを解決する。
  const { metafile } = await build({
    absWorkingDir: dir, entryPoints:[...entryPoints], bundle: true, format: "esm", platform: "browser",
    write: false, outdir: "out", metafile: true
  });
  const visited = new Set();
  function visit(name, path) {
    assert.ok(!path.includes(name), [...path, name].join(" → "));
    if (visited.has(name)) return;
    visited.add(name);
    for (const edge of metafile.inputs[name].imports) {
      assert.ok(edge.original.startsWith("./") && edge.original.slice(2) === edge.path,
        name + " から直接配信できない参照 " + edge.original);
      visit(edge.path, [...path, name]);
    }
  }
  for (const entry of entryPoints) visit(entry, []);
  assert.deepEqual([...visited].sort(), scripts.sort());
});
