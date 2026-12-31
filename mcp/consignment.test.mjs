import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
test("consignment MCP persistence, conflict and read-only",async t=>{
 const root=await mkdtemp(join(tmpdir(),"periods-"));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const connect=async write=>{
   const c=new Client({name:"test",version:"1"});
   await c.connect(new StdioClientTransport({command:process.execPath,args:["mcp/consignment.mjs",root],env:{SWEET_HOUSE_MCP_WRITE:write}}));
   t.after(()=>c.close());
   return c;
 };
 const w=await connect("1");
 const record={name:"consignment_record",arguments:{revision:0,month:"2026-09",owner:"test",total:null,report:"",note:"first",reportedPaid:true,payments:[]}};
 assert.ok(!(await w.callTool(record)).isError);
 assert.ok((await w.callTool(record)).isError);
 const c=await connect("0");
 assert.deepEqual((await c.listTools()).tools.map(t=>t.name),["consignment_history"]);
 const data=JSON.parse((await c.callTool({name:"consignment_history",arguments:{}})).content[0].text);
 assert.equal(data.periods[0].balance,null);
 assert.equal(data.periods[0].reportedPaid,true);
});

import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {randomBytes} from "node:crypto";
test("consignment API key is restricted to the ledger", {timeout:15000},async t=>{
 const root=await mkdtemp(join(tmpdir(),"period-api-"));
 const key=randomBytes(32).toString("hex");
 const app=spawn(process.execPath,["local-server.mjs"],{env:{PATH:process.env.PATH,PORT:"0",SWEET_HOUSE_ROOT_DIR:root,SWEET_HOUSE_AUTH_MODE:"line",SWEET_HOUSE_SESSION_SECRET:randomBytes(32).toString("hex"),CONSIGNMENT_MCP_KEY:key},stdio:["ignore","pipe","inherit"]});
 t.after(async()=>{app.kill();await rm(root,{recursive:true,force:true})});
 let base;
 for await(const line of createInterface({input:app.stdout})){
   const m=line.match(/localhost:(\d+)\//);
   if(m){base="http://127.0.0.1:"+m[1]+"/api/";break}
 }
 assert.ok(base);
 const headers={"x-consignment-key":key,"content-type":"application/json"};
 const url=base+"consignment-periods";
 assert.equal((await fetch(url,{headers:{"x-consignment-key":"x".repeat(64)}})).status,401);
 assert.equal((await fetch(base+"partner-loans",{headers})).status,401);
 const body=JSON.stringify({revision:0,month:"2026-09",owner:"fixture",reportedPaid:true});
 assert.equal((await fetch(url,{headers,method:"POST",body})).status,200);
 assert.equal((await fetch(url,{headers,method:"POST",body})).status,409);
 assert.equal((await (await fetch(url,{headers})).json()).periods[0].owner,"fixture");
});
