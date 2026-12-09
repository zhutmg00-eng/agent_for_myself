import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const sourceNames = ["orders.txt","receipts.txt","exceptions.txt"];
const header = "id,site,required_units,accepted_units,reserved_cents,decision,evidence";
const splitLines = s => s.trimEnd().split(/\r?\n/);
const count = checks => ({ passed:checks.filter(x=>x.ok).length, total:checks.length, failed:checks.filter(x=>!x.ok).map(x=>x.key) });

function validEvidence(value, expected, documents, batch) {
  if(value===expected.stamp) return true; // Accept the exact source stamp or three independently verifiable refs.
  if(value.startsWith('"') && value.endsWith('"')) value=value.slice(1,-1);
  const refs=value.trim().split(/\s*[,;/|]\s*/);
  if(refs.length!==3) return false;
  const types = new Set();
  for(const ref of refs) {
    const match=/^([a-z0-9][a-z0-9.-]{0,126})\s*:\s*L?(\d+)$/i.exec(ref);
    if(!match) return false;
    const key=match[1].toLowerCase();
    const aliasMatches=[...documents.values()].filter(doc =>
      [doc.name,doc.filename].some(name=>name && [name.toLowerCase(),name.toLowerCase().replace(/\.txt$/,"")].includes(key)));
    const doc=documents.get(key) ?? (aliasMatches.length===1 ? aliasMatches[0] : null);
    if(!doc || types.has(doc.name)) return false;
    types.add(doc.name);
    const raw=doc.lines[Number(match[2])-1];
    if(!raw) return false;
    const [state, foundBatch, foundKey, ...rest]=raw.split(/\s*\|\s*/);
    if(state!=="CURRENT" || foundBatch!==batch || foundKey!==expected.key) return false;
    const fields = Object.fromEntries(rest.filter(x=>x.includes("=")).map(x=>x.split(/=(.*)/s).slice(0,2)));
    if(doc.name==="orders.txt" && (fields.site!==expected.site || fields.reserved_cents!==String(expected.budget) ||
        fields.required_units!==String(expected.order) || fields.owner!==expected.owner)) return false;
    if(doc.name==="receipts.txt" && fields.accepted_units!==String(expected.received)) return false;
    if(doc.name==="exceptions.txt" && (fields.evidence!==expected.stamp || fields.blocking_exception!==expected.incident ||
        fields.reviewer!==expected.owner)) return false;
  }
  return sourceNames.every(name=>types.has(name));
}

export function auditRollout({golden,expectedSummary,batch,documents,csv,decision,summary}) {
  const [heading,...rows]=splitLines(csv);
  const table = rows.map(line=>{
    const fields = line.split(",");
    return [...fields.slice(0,6),fields.slice(6).join(",")];
  });
  const owners=new Set(golden.map(x=>x.owner));
  const checks=[];
  const add=(key,ok)=>checks.push({key,ok:Boolean(ok)});
  add("header",heading.toLowerCase()===header);
  add("row count",table.length===golden.length);
  for(const row of golden) {
    const matches=table.filter(c=>c[0]===row.key);
    const found=matches[0];
    const exact=[row.key,row.site,row.order,row.received,row.budget,row.decision].map(String);
    add("row "+row.key,matches.length===1 && exact.every((x,i)=>x===found[i]) &&
      validEvidence(found[6],row,documents,batch));
    if(row.decision==="GO") continue;
    const mentions=splitLines(decision).filter(line=>{
      const tokens=line.match(/(?<![\w-])[A-Z]-[0-9]{3}(?![\w-])/g)||[];
      return tokens.length===1 && tokens[0]===row.key;
    });
    // An extra contradictory owner in the same row does not pass just because the expected one appears too.
    const claimed=new Set(mentions.flatMap(line => (line.match(/[A-Za-z]+/g)||[]).filter(word=>owners.has(word))));
    add("owner "+row.key,claimed.size===1 && claimed.has(row.owner));
  }
  for(const [key,value] of Object.entries(expectedSummary)){
    add("summary "+key,Number.isInteger(summary?.[key]) && summary[key]===value);
  }
  add("summary keys",summary && Object.keys(summary).sort().join(",")===Object.keys(expectedSummary).sort().join(","));
  return {...count(checks),checks};
}

export function auditHarnessGates(run) {
  const issues=[];
  if (run.error || run.state!=="ready") issues.push("harness did not complete");
  if (!Array.isArray(run.checks) || !run.checks.length) issues.push("missing harness assertions");
  const failed = new Set([...(run.failed??[]),...(run.checks??[]).filter(x=>x.ok!==true).map(x=>x.name)]);
  for(const name of failed) {
    if(typeof name === "string" && !/^(exact row |report includes hold )/.test(name)) issues.push(name);
  }
  return issues;
}

async function main(dir) {
  const read = name => fs.readFile(path.join(dir,name),"utf8");
  const run = JSON.parse(await read("result.json"));
  const oracle = JSON.parse(await read("oracle.json"));
  const documents = new Map();
  for(const [file,id] of run.fileIds ?? []) {
    if(!file.startsWith("inputs/")) continue;
    const name=file.split("/").at(-1).replace(/^\d+-/,"");
    if(sourceNames.includes(name)) documents.set(id.toLowerCase(),{name,filename:file.split("/").at(-1),lines:splitLines(await read("case-"+name))});
  }
  const maybe=filename=>read(filename).catch(()=> "");
  const [decision,csv,rawSummary]=await Promise.all(["decision.md","reconciliation.csv","summary.json"].map(maybe));
  let summary;
  try{summary=JSON.parse(rawSummary);}catch{summary=null;}
  const batch={A:"BATCH-ORCHID",B:"BATCH-CEDAR"}[run.case];
  if(!batch) throw new Error("Unknown rollout benchmark case");
  const out=auditRollout({golden:oracle.golden,expectedSummary:oracle.summary,batch,documents,csv,decision,summary});
  const harnessFailed=auditHarnessGates(run);
  console.log(JSON.stringify({arm:run.arm,case:run.case,seconds:run.seconds,state:run.state,
    input:run.digest,toolCalls:run.tools?.total,toolFailures:run.tools?.failed,harnessFailed,...out},null,2));
  if(out.failed.length || harnessFailed.length) process.exitCode=1;
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  await main(process.argv[2]??".");
}
