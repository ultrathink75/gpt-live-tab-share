// Wrangler 同梱のローカルランタイムで RPC・SQLite・R2 の実際の受け渡しを確認する。
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { build } from "esbuild";
import assert from "node:assert/strict";

const {outputFiles} = await build({
  stdin:{resolveDir:process.cwd(),contents:`
    import {historyFiles} from "./src/index.ts";
    export {FolderCoordinator} from "./src/entry.ts";
    export default {async fetch(_,env) {
      const folder = "20261220-100000", prefix = "test/", root = prefix+folder+"/";
      const stub = env.FOLDERS.getByName(root);
      const put = () => stub.mutate({action:"put",key:root+"manual.md",body:new Uint8Array(5*1024*1024),version:"new"});
      const saves = await Promise.all([put(),put()]);
      const key = root+".history";
      const files = [{name:"manual.md",etag:(await env.STORE.head(root+"manual.md")).etag}];
      const change = async path => stub.mutate({action:"history",path:"/api/history/"+path,folder,prefix,files,
        version:(await env.STORE.head(key))?.etag ?? null});
      const gate = async () => (await stub.mutate({action:"check-part",key:root+"recording-01.webm"})).status;
      const checks = [await gate(),saves.map(r=>r.status).sort(),(await change("protect")).status,(await change("delete")).status,(await change("unprotect")).status,(await change("delete")).status,
        await gate(),(await change("purge")).status,await gate(),(await put()).status,(await env.STORE.list()).objects.length];
      const name="20261220-133000/project.json";
      const projectStub=env.FOLDERS.getByName(prefix+"20261220-133000/");
      const body=new TextEncoder().encode(JSON.stringify({project:"案件 & 研修"}));
      await projectStub.mutate({action:"put",key:prefix+name,body,version:"new"});
      const retry=async body=>(await projectStub.mutate({action:"put",key:prefix+name,body,version:null})).status;
      checks.push(await retry(body),await retry(new Uint8Array(body.length)));
      const movie=prefix+"20261220-133000/recording-01.webm";
      const {uploadId,recordingId}=await (await projectStub.mutate({action:"mpu-create",key:movie})).json();
      const part=await env.STORE.resumeMultipartUpload(movie,uploadId).uploadPart(1,body);
      const finish=async id=>(await projectStub.mutate({action:"mpu-complete",key:movie,uploadId,
        body:{parts:[part],recordingId:id,size:body.length,newOnly:true}})).status;
      checks.push(await finish(recordingId),await finish(recordingId),await finish(crypto.randomUUID()));
      const read=path=>historyFiles(env.STORE,prefix,new URL("https://test.local/api/history"+path),null);
      const {files:[entry]}=await (await read("?projects=1")).json();
      const current=await read("/file?name="+name+"&version="+entry.etag);
      const stale=await read("/file?name="+name+"&version=other");
      return Response.json([...checks,entry.project,(await current.json()).project,stale.status]);
    }};
  `},bundle:true,format:"esm",target:"es2022",external:["cloudflare:workers"],write:false
});
const mf = new Miniflare(convertV4MiniflareOptions({modules:true,script:outputFiles[0].text,compatibilityDate:"2026-12-19",
  durableObjects:{FOLDERS:{className:"FolderCoordinator",useSQLite:true}},r2Buckets:["STORE"]}));
try {
  const res = await mf.dispatchFetch("http://localhost/");
  assert.equal(res.status,200,await res.clone().text());
  assert.deepEqual(await res.json(),[204,[200,409],200,409,200,200,409,200,409,409,0,200,409,200,200,409,"案件 & 研修","案件 & 研修",409]);
  console.log("FolderCoordinator RPC / SQLite / R2 OK");
} finally { await mf.dispose(); }
