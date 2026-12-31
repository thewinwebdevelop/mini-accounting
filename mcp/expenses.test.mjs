import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {chmod,mkdtemp,rm,writeFile,mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {randomBytes,createHash} from "node:crypto";

test("expense stdio talks to isolated API, duplicate import, draft and restricted key",{timeout:30000},async t=>{
  const root=await mkdtemp(join(tmpdir(),"expense-mcp-"));
  const key=randomBytes(32).toString("hex");
  const secret=join(root,"key");
  await writeFile(secret,key,{mode:0o600});
  const app=spawn(process.execPath,["local-server.mjs"],{env:{
    PATH:process.env.PATH,HOME:process.env.HOME,SWEET_HOUSE_PYTHON:process.env.SWEET_HOUSE_PYTHON||"",
    PORT:"0",SWEET_HOUSE_ROOT_DIR:root,SWEET_HOUSE_AUTH_MODE:"line",LINE_WORKFLOW_ENABLED:"1",
    SWEET_HOUSE_SESSION_SECRET:randomBytes(32).toString("hex"),EXPENSE_MCP_OWNER:"fixture",
    EXPENSE_MCP_HASH:createHash("sha256").update(key).digest("hex")
  },stdio:["ignore","pipe","inherit"]});
  t.after(async()=>{app.kill();await rm(root,{recursive:true,force:true})});
  let base;
  for await(const line of createInterface({input:app.stdout})){
    const m=line.match(/localhost:(\d+)\//);
    if(m){base="http://127.0.0.1:"+m[1];break}
  }
  assert.ok(base);
  const headers={"x-expense-key":key,"content-type":"application/json"};
  assert.equal((await fetch(base+"/api/expense-assistant",{method:"POST",body:"{}"})).status,401);
  assert.equal((await fetch(base+"/api/workflow-documents",{headers})).status,401);
  assert.equal((await fetch(base+"/api/expense-assistant",{method:"POST",headers,body:'{"action":"approve"}'})).status,400);
  const connect=async (write,file=null)=>{
    const c=new Client({name:"test",version:"1"});
    await c.connect(new StdioClientTransport({command:process.execPath,args:["mcp/expenses.mjs",base,...(file===null?[secret]:[])],env:{SWEET_HOUSE_MCP_WRITE:write,SWEET_HOUSE_EXPENSE_KEY_FILE:file??""}}));
    t.after(()=>c.close());
    return c;
  };
  const ro=await connect("0");
  assert.deepEqual((await ro.listTools()).tools.map(t=>t.name),["expense_templates","expense_status"]);
  assert.equal((await ro.callTool({name:"expense_templates",arguments:{}})).isError,false);
  const restricted=join(root,"restricted");
  await writeFile(restricted,"fixture-only",{mode:0o600});
  const denied=await connect("0",restricted);
  const result=await denied.callTool({name:"expense_templates",arguments:{}});
  assert.equal(result.isError,true);
  assert.match(result.content[0].text,/ปฏิเสธสิทธิ์/);
  await chmod(restricted,0o644);
  for (const [file,expected] of [[restricted,/อ่านไฟล์สิทธิ์/],["",/SWEET_HOUSE_EXPENSE_KEY_FILE/],[join(root,"missing"),/อ่านไฟล์สิทธิ์/]]) {
    const client=await connect("0",file);
    const reply=await client.callTool({name:"expense_templates",arguments:{}});
    assert.equal(reply.isError,true);
    assert.match(reply.content[0].text,expected);
    assert.ok(!reply.content[0].text.includes(root));
  }
  const c=await connect("1",secret);
  const call=async(name,args={},bad=false)=>{
    const r=await c.callTool({name,arguments:args});
    assert.equal(!!r.isError,bad,r.content[0].text);
    if(!bad)return JSON.parse(r.content[0].text);
  };
  assert.equal((await call("expense_templates")).templates.length,4);
  const path=join(root,".codex-attachments","invoice.png");
  await mkdir(join(root,".codex-attachments"));
  await writeFile(path,Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=","base64"));
  const data={paths:[path],templateId:"director_expense_transfer",extraction:{fields:{
    accountingMonth:"2026-11",expenseDate:"2026-11-01",documentNo:"TEST-1",vendorName:"Shop",description:"Paper",requesterName:"Owner",businessPurpose:"Office"
  },lines:[{description:"Paper",quantity:"1",unitCost:"100",amountBeforeVat:"100",vatAmount:"7"}]}};
  await call("expense_import",{...data,paths:[secret]},true);
  const a=await call("expense_import",data);
  assert.equal(a.netPayment,"107.00");
  assert.equal((await call("expense_import",data)).batchId,a.batchId);
  const draft={batchId:a.batchId,revision:a.revision,documentNo:a.documentNo,confirmManual:true};
  await call("expense_create_draft",{...draft,revision:0},true);
  const b=await call("expense_create_draft",draft);
  assert.equal(b.state,"manual",JSON.stringify(b));
  assert.equal(b.steps[0].status,"draft");
  await call("expense_create_draft",draft,true);
  assert.equal((await call("expense_status",{batchId:a.batchId})).transactionNo,b.transactionNo);
});
