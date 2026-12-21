import {retryStep} from "./resend.mjs";
// 1 ファイルずつ、録画は範囲取得。マニフェストは全件の検証後だけ作る。
const chunk=8*1024*1024;
const plan="coach-plan.json";
const manifest="coach-backup.json";
async function digest(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");
}
export function localSource(file) {
  return {size:file.size,modified:file.lastModified,read:(a,b)=>file.slice(a,b).arrayBuffer()};
}
export async function fingerprints(source,write,expected,check=()=>{}) {
  check();
  if (!Number.isSafeInteger(source.size) || source.size<0) throw new Error("サイズ不明です。");
  const hashes=[];
  for(let a=0;a<source.size;a+=chunk) {
    const b=Math.min(source.size,a+chunk);
    const bytes=await source.read(a,b);
    check();
    if (bytes.byteLength!==b-a) throw new Error("ファイルが途中で切れています。");
    const hash=await digest(bytes);
    check();
    if (expected && expected[hashes.length]!==hash) throw new Error("バックアップの内容が変更されています。");
    hashes.push(hash);
    if (write) await write(bytes);
    check();
  }
  if (expected && hashes.length!==expected.length) throw new Error("バックアップが不足しています。");
  return hashes;
}
async function existing(dir,name) {
  try { return await dir.getFileHandle(name); }
  catch(e) { if(e.name!=="NotFoundError") throw e; }
}
export async function copyNew(dir,name,source,expected,check=()=>{},placeholder) {
  check();
  const old=await existing(dir,name);
  if (old && (!placeholder || !await old.isSameEntry(placeholder) || (await old.getFile()).size)) throw new Error(name+" は既にあるので上書きしません。");
  check();
  const handle=await dir.getFileHandle(name,{create:true});
  const writer=await handle.createWritable({mode:"exclusive"});
  let hashes;
  try {
    hashes=await fingerprints(source,bytes=>writer.write(bytes),expected,check);
    if ((await handle.getFile()).size) throw new Error(name+" が変更されました。");
    check();
    await writer.close();
  } catch(e) { await writer.abort().catch(()=>{}); throw e; }
  check();
  const file=await handle.getFile();
  if(file.size!==source.size) throw new Error(name+" のサイズが一致しません。");
  await fingerprints(localSource(file),null,hashes,check);
  return hashes;
}
export function historyBackup({$,run,say,opened,filtered,dirty,api,timed,storeHeaders,fileUrl,remoteFolders,folderName,validFile,window,confirm}) {
  let active=false,controller;
  function check() { if(controller.signal.aborted) throw new Error("中止しました。書き込み済みのファイルは残ります。"); }
  $("stopBackup").onclick=()=>{
    if(!active) return;
    controller.abort();
    say("backupState","中止処理中です。実行中のディスク操作が終わるまでお待ちください。");
  };
  function task(id,job) {
    run(id,"backupState",async()=>{
      if(active) throw new Error("ほかのコピー・照合が終了するまでお待ちください。");
      if(dirty()) throw new Error("編集中の内容を保存してから実行してください。");
      if(!window.showDirectoryPicker) throw new Error("PC の Chrome または Edge で開いてください。");
      active=true;
      controller=new AbortController();
      $("stopBackup").hidden=false;
      say("backupState","");
      try { await job(); check(); }
      catch(e) {
        if(!controller.signal.aborted) throw e;
        say("backupState","中止しました。保存済みのファイルは残ります。再開前に保存先を確認してください。");
      }
      finally { active=false; $("stopBackup").hidden=true; }
    });
  }
  const pick=()=>window.showDirectoryPicker({mode:"readwrite"});
  async function source(item,name) {
    const file=item.files.get(name);
    if(!item.cloud) return localSource(await file.getFile());
    return {size:file.size,read:(start,end)=>{
      check();
      const headers={...storeHeaders(item.prefix),Range:"bytes="+start+"-"+(end-1)};
      return timed(fileUrl(item,name),{headers,signal:controller.signal},120000,async res=>{
        if(res.status!==206 || res.headers.get("X-File-Version")!==file.etag ||
          res.headers.get("Content-Range")!=="bytes "+start+"-"+(end-1)+"/"+file.size)
          throw new Error("R2 の版または範囲が一致しません。再読み込みしてください。");
        return res.arrayBuffer();
      });
    }};
  }
  const jsonSource=value=>localSource(new Blob([JSON.stringify(value)]));
  // 再開時も選択中の一覧からだけ読み取る。計画ファイルの値をパスや URL に使わない。
  async function resumeFile(dir,name,input) {
    check();
    const old=await existing(dir,name);
    if(!old) return copyNew(dir,name,input,null,check);
    const file=await old.getFile();
    check();
    if(!file.size && input.size && confirm(dir.name+"/"+name+" は空です。中断時に作られた空ファイルとして書き込みますか？"))
      return copyNew(dir,name,input,null,check,old);
    if(file.size!==input.size) throw new Error(name+" のサイズが異なります。上書きせずに中断しました。");
    const hashes=await fingerprints(input,null,null,check);
    return fingerprints(localSource(file),null,hashes,check);
  }
  async function backup(list,resume=false) {
    const parent=await pick();
    check();
    const root=resume ? parent : await parent.getDirectoryHandle("coach-"+crypto.randomUUID(),{create:true});
    if(resume && (await (await existing(root,manifest))?.getFile())?.size)
      throw new Error("目録がすでにあります。完成済みの控えには追加しません。");
    const entries=[];
    for(const item of list) for(const [name,file] of item.files) {
      check();
      const meta=item.cloud ? file : await file.getFile();
      entries.push({item,name,info:[item.name,name,meta.size,item.cloud ? file.etag : meta.lastModified,item.cloud ? item.prefix : null]});
    }
    const info=entries.map(e=>JSON.stringify(e.info)).sort();
    // 保存元の識別子や版情報は照合値にまとめる。
    const selection={format:1,selection:await digest(new TextEncoder().encode(JSON.stringify(info)))};
    check();
    if(resume) {
      const recorded=await existing(root,plan);
      if(!recorded) throw new Error("再開情報がありません。中断した coach- フォルダを選択してください。");
      const saved=await recorded.getFile();
      if(saved.size!==jsonSource(selection).size || await saved.text()!==JSON.stringify(selection))
        throw new Error("前回と対象または元ファイルが異なります。同じ会話・絞り込みで再開してください。");
    } else await copyNew(root,plan,jsonSource(selection),null,check);
    const files=[];
    for(const {item,name,info} of entries) {
      check();
      const dir=await root.getDirectoryHandle(item.name,{create:true});
      say("backupState","コピー・検証中 "+(files.length+1)+"/"+entries.length+" "+item.name+"/"+name);
      const input=await source(item,name);
      if(input.size!==info[2] || (!item.cloud && input.modified!==info[3])) throw new Error(name+" が変更されました。");
      const hashes=resume ? await resumeFile(dir,name,input) : await copyNew(dir,name,input,null,check);
      files.push({folder:item.name,name,size:input.size,hashes});
    }
    check();
    const index=jsonSource({format:1,files});
    if(resume) await resumeFile(root,manifest,index);
    else await copyNew(root,manifest,index,null,check);
    say("backupState",root.name+" に "+files.length+" ファイルを保存・検証しました。");
  }
  function start(list) {
    if(!list.length || list.some(x=>!x.files.size || x.error)) throw new Error("読み込める記録を選択してください。");
    const resume=$("resumeBackup").checked;
    if(confirm(list.length+" 件の保存済みファイルを録画も含めて PC にコピーしますか？"+
      (resume ? " 中断した coach- フォルダを選んでください。" : ""))) return backup(list,resume);
  }
  task("backupOne",()=>start([opened()]));
  task("backupAll",()=>start(filtered()));
  task("restoreBackup",async()=>{
    const root=await window.showDirectoryPicker();
    check();
    const completed=await existing(root,manifest);
    if(!completed) throw new Error("目録がありません。中断したバックアップは、保存元を開いて再開してください。");
    const index=await completed.getFile();
    if(index.size>16*1024*1024) throw new Error("目録が大きすぎます。");
    const {format,files}=JSON.parse(await index.text());
    if(format!==1 || !Array.isArray(files) || !files.length || files.some(f=>typeof f.folder!=="string" ||
       !folderName.test(f.folder) || typeof f.name!=="string" || !validFile.test(f.name) ||
       !Number.isSafeInteger(f.size) || f.size<0 || !Array.isArray(f.hashes) || f.hashes.length!==Math.ceil(f.size/chunk)))
       throw new Error("目録を確認してください。");
    check();
    if(!confirm(files.length+" ファイルの復元先の親フォルダを選んでください。既存ファイルは変更しません。")) return;
    const dest=await pick();
    let saved=0;
    const conflicts=[];
    for(const {folder,name,size,hashes} of files) {
      check();
      say("backupState","復元中 "+folder+"/"+name);
      const src=await root.getDirectoryHandle(folder);
      const file=await (await src.getFileHandle(name)).getFile();
      if(file.size!==size) throw new Error(name+" のサイズが違います。");
      const input=localSource(file);
      await fingerprints(input,null,hashes,check);
      const dir=await dest.getDirectoryHandle(folder,{create:true});
      const old=await existing(dir,name);
      if(old) {
        const local=await old.getFile();
        if(local.size!==size || JSON.stringify(await fingerprints(localSource(local),null,null,check))!==JSON.stringify(hashes))
          conflicts.push(folder+"/"+name);
        continue;
      }
      await copyNew(dir,name,input,hashes,check);
      saved++;
    }
    say("backupState",saved+" 件復元・同一 "+(files.length-saved-conflicts.length)+" 件・相違 "+conflicts.length+" 件（上書きなし）\n"+conflicts.join("\n"));
  });
  async function upload(item,name,file) {
    const path=item.name+"/"+name;
    const headers={...storeHeaders(item.prefix),"X-File-Version":"new"};
    let bytes=0,retries=0;
    const send=(action,body,extra="",method="POST")=>{
      const cleanup=action==="mpu-abort";
      let replay=false;
      const run=()=>api("/api/store/"+action+"?name="+encodeURIComponent(path)+extra,
        {method,headers:replay ? {...headers,"X-Retry-Save":"1"} : headers,body,signal:cleanup?undefined:controller.signal},cleanup?10000:120000);
      if(cleanup) return run();
      const progress=()=>say("backupState",name+" ・ "+bytes+" / "+file.size+" B ・ 再試行 "+retries+" 回");
      progress();
      return retryStep(run,controller.signal,()=>{replay=true;retries++;progress();},window);
    };
    let result;
    if (!/\.(mp4|webm)$/.test(name)) result=await send("put",file);
    else {
      const {uploadId,recordingId}=await send("mpu-create");
      const extra="&uploadId="+encodeURIComponent(uploadId);
      const parts=[];
      try {
        for(let start=0;start<file.size;start+=chunk) {
          check();
          const n=parts.length+1;
          const block=file.slice(start,start+chunk);
          const part=await send("mpu-part",block,extra+"&part="+n,"PUT");
          if(!part.etag || part.partNumber!==n || part.size!==block.size || part.key!==item.prefix+path) throw new Error("録画の送信に失敗しました。");
          parts.push({partNumber:n,etag:part.etag});
          bytes+=block.size;
        }
        check();
        result=await send("mpu-complete",JSON.stringify({parts,recordingId,size:file.size,newOnly:true}),extra);
        if(result.recordingId!==recordingId) throw new Error("録画の識別子が一致しません。");
      } catch(e) { await send("mpu-abort",null,extra).catch(()=>{}); throw e; }
    }
    if(!result.ok || result.size!==file.size || result.key!==item.prefix+path) throw new Error("保存を確認できません。");
  }
  task("compareFiles",async()=>{
    const selected=opened();
    if(!selected.cloud) throw new Error("R2 で照合したい会話を選択してください。");
    const root=await pick();
    const dir=root.name===selected.name?root:await root.getDirectoryHandle(selected.name);
    const remote=(await remoteFolders(selected.name,false,undefined,{signal:controller.signal})).find(x=>x.name===selected.name && x.prefix===selected.prefix);
    if(!remote) throw new Error("R2 を開き直してください。");
    const pc=new Map(),missing=[],extra=[],changed=[];
    for await (const handle of dir.values()) {
      check();
      if(handle.kind==="file" && validFile.test(handle.name)) pc.set(handle.name,await handle.getFile());
    }
    for(const [name,file] of remote.files) {
      check();
      say("backupState","照合中 "+name);
      if(!pc.has(name)) missing.push(name);
      else if(file.size!==pc.get(name).size || JSON.stringify(await fingerprints(await source(remote,name),null,null,check))!==
        JSON.stringify(await fingerprints(localSource(pc.get(name)),null,null,check))) changed.push(name);
    }
    for(const name of pc.keys()) if(!remote.files.has(name)) extra.push(name);
    check();
    const info="PC に不足 "+(missing.join(", ")||"なし")+"\nR2 に不足 "+(extra.join(", ")||"なし")+"\n相違（変更しません） "+(changed.join(", ")||"なし");
    say("backupState",info);
    let count=0;
    if(missing.length && confirm(info+"\nPC に不足しているファイルを R2 から補いますか？"))
      for(const name of missing) { check(); await copyNew(dir,name,await source(remote,name),null,check); count++; }
    check();
    if(extra.length && confirm(remote.name+" の次のファイルを PC から本人の R2 に送信しますか？\n"+extra.join("\n")))
      for(const name of extra) { check(); await upload(remote,name,pc.get(name)); count++; }
    if(count) say("backupState",info+"\n"+count+" 件補完しました。一覧を開き直し、再照合してください。");
  });
}
