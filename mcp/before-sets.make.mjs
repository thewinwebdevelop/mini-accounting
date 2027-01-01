// Makes fixtures/before-sets.tgz: jobs that the server and MCP from before the monthly sets left behind.
// Run it from a checkout of that version (209afed) with its packages installed:
//   cd <old checkout> && node <this checkout>/mcp/before-sets.make.mjs <out.tgz>
// The server and the MCP start from the current folder, so they are the old ones. All data is made up.
import {execFileSync} from "node:child_process";
import {existsSync} from "node:fs";
import {cp,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {ROOT} from "./before-sets.fixture.mjs";
import {fakeGoogle} from "./google.fixture.mjs";
import {approval,fixture,python} from "./expense-sets.fixture.mjs";

const out=resolve(process.argv[2]);
if(existsSync("forms/expense-set.logic.js")) throw new Error("run this from the version before the monthly sets");
const later=[];
const t={after:f=>later.unshift(f)};
try {
  const google=await fakeGoogle(t);
  const f=await fixture(t,{google,signing:false,template:false,clock:"2027-01-01T03:00:00Z"});
  await mkdir(join(f.root,"config"),{recursive:true});
  await writeFile(join(f.root,"config","company-settings.json"),JSON.stringify({legalName:"หจก. บ้านตัวอย่าง",taxId:"0999999999990",branch:"สำนักงานใหญ่",address:"1 ถนนตัวอย่าง กรุงเทพมหานคร 10000"}));
  const jobs={};
  const start=async(name,accountingMonth="2026-12",templateId="director_expense_transfer")=>{
    const names=["receipt","slip","photo"].map(x=>`${name}-${x}`);
    // Red, green and blue, each a little different per job, so a page of a PDF tells which file it shows.
    const paths=names.map(n=>join(f.folder,`${n}.png`));
    execFileSync(python,["-c",`
import sys
from PIL import Image
for i,p in enumerate(sys.argv[2:]): Image.new("RGB",(60,60),tuple(210 if c==i else 20+int(sys.argv[1]) for c in range(3))).save(p)
`,String(Object.keys(jobs).length),...paths]);
    const a=await f.ok("import",{paths,evidenceTypes:["receipt","vendorPaymentSlip","businessEvidence"],evidenceSteps:templateId==="director_expense_cash"?[[1],[1,3],[3]]:[[1],[1,2],[2]],templateId,extraction:{fields:{
      accountingMonth,expenseDate:`${accountingMonth}-20`,documentNo:`OLD-${name}`,vendorName:`ร้านตัวอย่าง ${name}`,description:"กระดาษ",requesterName:"ผู้เบิก ตัวอย่าง",businessPurpose:"ใช้ในสำนักงาน"},
      lines:[{description:"กระดาษ A4",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]}});
    const d=await f.ok("create_draft",{batchId:a.batchId,revision:a.revision,documentNo:`OLD-${name}`,confirmManual:true});
    return jobs[name]={batchId:a.batchId,transactionNo:d.transactionNo,accountingMonth,templateId,files:names};
  };
  const approve=async(job,times)=>{
    let answer=await f.ok("prepare_step",{batchId:job.batchId});
    for(let i=0;i<times&&answer.workflowStatus!=="completed";i++) {
      if(!answer.document) answer=await f.ok("prepare_step",{batchId:job.batchId});
      answer=await f.ok("approve_step",approval(job.batchId,answer.document));
    }
    return answer;
  };
  const sync=async job=>{for(const to of ["sheet","drive"]) await f.ok(`sync_${to}`,{batchId:job.batchId,confirmSync:true})};
  for(const by of ["mcp","web"]) {
    await start(`draft-${by}`);
    await approve(await start(`waiting-${by}`,"2026-12",by==="mcp"?"director_expense_cash":undefined),0);
    await approve(await start(`partly-${by}`),1);
  }
  for(const [name,month] of [["december","2026-12"],["january","2027-01"]]) {
    const job=await start(name,month);
    const done=await approve(job,9);
    if(done.workflowStatus!=="completed") throw new Error(JSON.stringify([done.continueError,done.nextAction,done.nextStep,done.question]));
    await sync(job);
  }
  const work=await mkdtemp(join(tmpdir(),"before-sets-"));
  later.push(()=>rm(work,{recursive:true,force:true}));
  for(const part of ["data","documents","config",".codex-attachments"]) if(existsSync(join(f.root,part))) await cp(join(f.root,part),join(work,part),{recursive:true});
  execFileSync(python,["-c","import sqlite3,sys\nfor p in sys.argv[1:]: c=sqlite3.connect(p); c.execute('pragma wal_checkpoint(truncate)'); c.close()",...["sweet-house","line-workflow"].map(n=>join(work,"data",`${n}.sqlite`))]);
  // A few files name the folder they are in. openBefore() puts the new one there.
  for(const e of await readdir(work,{recursive:true,withFileTypes:true})) if(e.isFile()&&e.name.endsWith(".json")) {
    const at=join(e.parentPath,e.name),text=await readFile(at,"utf8");
    if(text.includes(f.root)) await writeFile(at,text.replaceAll(f.root,ROOT));
  }
  await writeFile(join(work,"before.json"),JSON.stringify({jobs,google:google.save()},null,1));
  execFileSync("tar",["--uid","0","--gid","0","--uname","root","--gname","root","-czf",out,"-C",work,"."],{env:{...process.env,COPYFILE_DISABLE:"1"}});
} finally { for(const f of later) await f(); }
