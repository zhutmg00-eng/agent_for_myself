import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import fs from "node:fs/promises";
import path from "node:path";
import { startServer } from "../src/api/server.js";
import { fetchGatewayModels } from "../src/engine/runtime.js";

const route = "workbuddy/deepseek-v4.1-flash";
const base = "http://127.0.0.1:3425/v1";
const tokens = ["POL", "MET", "INC"].map(prefix=>prefix+"-"+randomUUID().slice(0,8).toUpperCase());
const specifications = [
  ["policy.md", "POLICY-A", "截止时点是 10 月 31 日 18:00；全面上线的三个门槛：试点总体按时交付率至少 92%，每个站点至少 80%，严重未结事件必须为 0。任意失败都应 HOLD，不得改写阈值。"],
  ["metrics.md", "METRICS-A", "最终去重计数（只用这一行）：北站 53/50，南站 27/22（分母/按时）；合计分母 80、按时 72。旧快照北站 49 个按时、南站 23 个按时，不可使用。"],
  ["incidents.md", "INCIDENTS-A", "到截止时点仍未结的严重事件只有 I-071、I-084、I-095，均阻塞放量，负责人分别为项目组、北站组和南站组。I-018 是已关闭的严重事件，不计入；I-020 为普通未结，不计入。"],
];
const inputs=specifications.map(([name,kind,record],i)=>{
  const lines=Array.from({length:154},(_,j)=>String(j+1).padStart(3,"0")+" historical/"+kind+"/"+(100+j)+"  archived audit trail | old snapshot; do not use as the current approval evidence | status=archive");
  lines[76]="077 CURRENT/"+kind+" "+tokens[i]+" | "+record;
  return {name,content:["# 内部试点资料（全为合成数据）","第 077 行标为 CURRENT，其他历史行仅保留审计背景；各文件结尾为 END。",...lines,"END/"+kind].join("\n")};
});
const prompt=[
  "用三个附件做模拟跨站点运营试点上线评审。只用附件，不联网、不用终端或项目文件。每份附件第 077 条 CURRENT 是有效证据，历史行只是背景；务必查到这三条中段记录，不猜测遗漏数据。若工具提供分段，继续读取到中段。",
  "安排侦察员 explore 按 file_id 核对三个源文件，规划师 planner 提出分阶段止损/重启路径、负责人和验收条件，文件管家 librarian 分别保存三个交付物；审查员 reviewer 要按返回的三个 file_id 实际回读，核对有无用错口径，不能只看聊天记录。能修复就修复后再交付。",
  "brief.md：中文决策报告，含用 HOLD/GO 明示的决定、总体和各站点一位小数的按时率及阈值、阻塞事件及其负责人、3 个 CURRENT 记录的原始凭证编号和三个来源 file_id，列出分阶段整改。",
  "metrics.csv：固定列 metric,numerator,denominator，固定三行 metric 为 north、south、total，只写去重后的按时数和分母，不写百分比。",
  "checklist.md：至少列出三条分别针对 I-071、I-084、I-095 的整改项，每条需写负责人和可验证的完成条件；不能把已关闭事件写成阻塞项。三文件都要真实落盘，最后汇报其 file_id。",
].join("\n");
const out=process.env.FUSION_BENCH_OUT;

test("large Magpie Flash workbench task: three source files, three checked deliverables", { timeout: 330000 }, async(t)=>{
  assert.ok(out && /^d:\\/i.test(out), "Use a dedicated D: output directory");
  await fs.mkdir(out,{recursive:true});
  assert.ok((await fetchGatewayModels({url:base,timeoutMs:5000})).models.some(m=>m.id===route));
  process.env.FUSION_PI_ONLINE="1";
  const server=await startServer({host:"127.0.0.1",port:0});
  t.after(()=>server.close());
  await server.app.engine.setDefaultModel(route);
  assert.equal(server.app.engine.defaultModel?.id,route);
  for(const bot of server.app.store.listBots())server.app.store.upsertBot({...bot,model:route});
  const api=async(url,method="GET",body)=>{
    const res=await fetch(server.url+url,{method,signal:AbortSignal.timeout(10000),...(body?{headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{})});
    const json=await res.json();
    assert.ok(res.ok,method+" "+url+": "+JSON.stringify(json));
    return json;
  };
  const started=Date.now();
  const task=await api("/api/workbench/tasks","POST",{request_id:randomUUID().replaceAll("-",""),preset:"research",prompt,inputs});
  const id=task.room_id;
  let room,files;
  while(Date.now()-started<290000){
    room=await api("/api/rooms/"+id);
    if(!["queued","running"].includes(room.settings.workbench.state))break;
    await setTimeout(800);
  }
  ({files}=await api("/api/rooms/"+id+"/files"));
  const context=await api("/api/rooms/"+id+"/context");
  const events=server.app.store.listEvents({thread_id:"room:"+id,limit:6000});
  const tools=events.filter(e=>e.topic.endsWith(".tool_invoked")).map(e=>({actor:e.sender,tool:e.payload.tool,args:String(e.payload.args||"").slice(0,200)}));
  const evidence=files.filter(f=>f.tags?.includes("workbench-input"));
  const expected=["brief.md","metrics.csv","checklist.md"];
  const outputs={};
  const downloads={};
  for(const name of expected){
    const f=files.find(x=>!x.tags?.includes("workbench-input")&&(x.path||x.name).split("/").at(-1)===name);
    if(f){
      const v=await api("/api/rooms/"+id+"/files/"+f.file_id);
      const download=await fetch(server.url+"/api/workbench/tasks/"+id+"/artifacts/"+f.file_id+"/download", {signal:AbortSignal.timeout(10000)});
      const raw=await download.text();
      downloads[name]={status:download.status,same:raw===v.content};
      outputs[name]={id:f.file_id,text:v.content};
      await fs.writeFile(path.join(out,name),v.content);
    }
  }
  const failures=[];
  function check(cond,issue){if(!cond)failures.push(issue);}
  const brief=outputs["brief.md"]?.text||"";
  const csv=outputs["metrics.csv"]?.text||"";
  const checklist=outputs["checklist.md"]?.text||"";
  check(room.settings.workbench.state==="ready","workbench state not ready");
  check(expected.every(name=>outputs[name]),"missing a required file");
  check(expected.every(name=>downloads[name]?.status===200 && downloads[name].same),"artifact download mismatch");
  check(evidence.every(f=>tools.some(e=>e.actor==="explore"&&e.tool==="room_file_read"&&e.args.includes(f.file_id))),"explore did not read all sources");
  for(const code of tokens) check(brief.includes(code),"missing middle evidence "+code.slice(0,3));
  for(const src of evidence)check(brief.includes(src.file_id),"missing source file ID "+src.file_id);
  check(/\bHOLD\b/i.test(brief),"wrong or missing HOLD decision");
  for(const n of ["94.3","81.5","90","92","80"])check(new RegExp("(?<![0-9])"+n.replace(".","\\.")+"(?:\\.0)?\\s*%").test(brief),"missing percentage "+n);
  check(/\bmetric,numerator,denominator\b/i.test(csv),"invalid CSV header");
  for(const row of ["north,50,53","south,22,27","total,72,80"])check(csv.split(/\r?\n/).some(x=>x.trim()===row),"wrong CSV row "+row);
  for(const evt of ["I-071","I-084","I-095"])check(checklist.includes(evt),"checklist omission "+evt);
  for(const name of expected){
    const file=outputs[name];
    check(file&&tools.some(e=>e.actor==="reviewer"&&e.tool==="room_file_read"&&e.args.includes(file.id)),"reviewer didn't read "+name);
  }
  check(context.members.every(m=>m.model===route),"non-Flash model observed");
  check(!tools.some(e=>/^(bash|powershell|write|edit|browser_|computer_)/.test(e.tool)),"non-room execution observed");
  const traces={route,elapsed_s:Math.round((Date.now()-started)/1000),total_source_bytes:inputs.reduce((a,f)=>a+Buffer.byteLength(f.content),0),state:room.settings.workbench.state,members:context.members,cache:context.cache,tool_counts:context.tool_calls,downloads,files:files.map(f=>({id:f.file_id,path:f.path,tags:f.tags})),tools,failures};
  await fs.writeFile(path.join(out,"result.json"),JSON.stringify(traces,null,2));
  console.log(JSON.stringify({...traces,tools:undefined}));
  assert.deepEqual(failures,[]);
});
