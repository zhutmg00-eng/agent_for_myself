import assert from "node:assert/strict";
import { test } from "node:test";
import { auditRollout, auditHarnessGates } from "../scripts/audit_rollout_quality.mjs";

test("rollout scorer accepts verifiable line references but rejects wrong owners and stale or crossed evidence", () => {
  const header="id,site,required_units,accepted_units,reserved_cents,decision,evidence";
  for(let i=0;i<12;i++) {
    const n=i+40+((Math.imul(i,97)>>>0)%7);
    const key="A-"+String(n).padStart(3,"0"), batch="BATCH-ORCHID";
    const golden=[{key,site:"NORTH",order:4,received:3,budget:650+i,decision:"HOLD_SHORT",
      stamp:"SIG-A-"+(729+i),incident:"CLOSED",owner:"QA"}];
    const g=golden[0];
    const expectedSummary={go:0,hold:1,go_cents:0};
    const start="CURRENT | "+batch+" | "+key+" | ";
    const lineVS=[
      "site=NORTH | reserved_cents="+g.budget+" | required_units=4 | owner=QA",
      "accepted_units=3 | receipt=RC-"+key,
      "blocking_exception=CLOSED | evidence="+g.stamp+" | reviewer=QA"
    ];
    const ids=["abcdef01","abcdef02","abcdef03"], names=["orders.txt","receipts.txt","exceptions.txt"];
    const documents=new Map(ids.map((id,j)=>[id,{name:names[j],filename:(j+1)+"-"+names[j],lines:["archived",start+lineVS[j],start.replace("CURRENT","ARCHIVED")+lineVS[j]]}]));
    const ref=ids.map(id=>id+":L2").join(";");
    const csv=(evidence)=>header+"\n"+[key,g.site,g.order,g.received,g.budget,g.decision,evidence].join(",");
    const decision=(owner)=>"| id | reason | owner |\n|---|---|---|\n| "+key+" | stamp "+g.stamp+" | "+owner+" |";
    const check=(evidence,owner,docs=documents)=>auditRollout({
      golden:[g,{...g,key:"A-999",owner:"Inventory",decision:"GO",stamp:"S-GO"}],
      expectedSummary:{go:1,hold:1,go_cents:g.budget},summary:{go:1,hold:1,go_cents:g.budget},
      batch,documents:docs,decision:decision(owner),
      csv:csv(evidence)+"\n"+["A-999",g.site,g.order,g.received,g.budget,"GO","S-GO"].join(",")
    }).failed;
    assert.deepEqual(check(ref,"QA"),[]);
    const alias = "1-orders:L2; 2-receipts:L2; 3-exceptions.txt:L2";
    assert.deepEqual(check(alias,"QA"),[]);
    assert.deepEqual(check(alias.replace("1-orders","9-orders"),"QA"),["row "+key]);
    const ambiguous=new Map(documents);
    ambiguous.set("abcdef04",{...documents.get(ids[0]),name:"duplicate.txt"});
    assert.deepEqual(check(alias,"QA",ambiguous),["row "+key]);
    assert.deepEqual(check(g.stamp,"QA"),[]);
    assert.deepEqual(check(ref,"Inventory (QA also mentioned)"),["owner "+key]);
    assert.deepEqual(check(ref,"Inventory"),["owner "+key]);
    assert.deepEqual(check(ref.replace(":L2",":L3"),"QA"),["row "+key]);
    assert.deepEqual(check(ref.replace(ids[0],ids[1]),"QA"),["row "+key]);
    const wrong=new Map(documents);
    wrong.set(ids[0],{name:names[0],lines:["archived",start+lineVS[0].replace("NORTH","SOUTH")]});
    assert.deepEqual(check(ref,"QA",wrong),["row "+key]);
  }
});

test("live harness defers only superseded assertions to the independent evaluator", () => {
  const run={state:"ready",checks:[{name:"exact model only",ok:true}],
    failed:["exact row A-041","report includes hold A-062","reviewed decision.md"]};
  assert.deepEqual(auditHarnessGates(run),["reviewed decision.md"]);
  assert.deepEqual(auditHarnessGates({...run,state:"failed"}),["harness did not complete","reviewed decision.md"]);
  assert.deepEqual(auditHarnessGates({...run,checks:[]}),["missing harness assertions","reviewed decision.md"]);
});
