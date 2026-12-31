const { openInventoryDatabase } = require("./inventory-db.logic.js");
const { supabaseRequest } = require("./supabase.logic.js");

function check(ok, message, statusCode = 400) {
  if (!ok) throw Object.assign(new Error(message), { statusCode });
}
function field(value, max=500) {
  check(typeof value === "string" && value.trim().length <= max, "รูปแบบข้อความไม่ถูกต้อง");
  return value.trim();
}
function summarize(entries) {
  const latest = new Map();
  for (const entry of entries) latest.set(entry.month,entry);
  return {revision:entries.length, periods:[...latest.values()].sort((a,b)=>b.month.localeCompare(a.month)), entries};
}
function validate(state,input) {
  check(input && input.revision === state.revision,"ข้อมูลเปลี่ยนแล้ว กรุณาโหลดใหม่",409);
  const month=field(input.month,7), owner=field(input.owner,150);
  check(owner && /^20\d\d-(0[1-9]|1[012])$/.test(month),"ตรวจชื่อและเดือน");
  const previous=state.periods.find(x=>x.month===month);
  check(!previous || previous.owner===owner,"งวดนี้มีผู้ฝากขายแล้ว");
  const report=field(input.report??""),note=field(input.note??"",2000);
  const reportedPaid=input.reportedPaid===true;
  const total=input.total??null;
  check(total===null || (Number.isSafeInteger(total)&&total>=0&&total<=1e12&&report),"ยอดต้องเป็นสตางค์และมีที่มาของยอด");
  const payments=input.payments??[];
  check(Array.isArray(payments)&&payments.length<=100,"ตรวจรายการโอน");
  const refs=new Set();
  let paid=0;
  const rows=payments.map(p=>{
    check(p && Number.isSafeInteger(p.amount)&&p.amount>0&&p.amount<=1e12,"ตรวจยอดโอน");
    const date=field(p.date,10),ref=field(p.ref,120),proof=field(p.proof);
    check(/^20\d\d-\d\d-\d\d$/.test(date)&&Number.isFinite(Date.parse(date))&&new Date(date).toISOString().startsWith(date)
      &&date<=new Date(Date.now()+25200000).toISOString().slice(0,10),"ตรวจวันโอนจริง");
    check(ref && proof && !refs.has(ref),"ขาดหลักฐานหรือเลขโอนซ้ำ");
    for(const other of state.periods) if(other.month!==month) {
      const shared=other.payments.find(x=>x.ref===ref);
      check(!shared || (date===shared.date && proof===shared.proof),"เลขโอนเดียวกันต้องใช้วันและหลักฐานเดียวกัน");
    }
    refs.add(ref);
    paid+=p.amount;
    return {date,ref,proof,amount:p.amount};
  });
  check(!previous || note,"กรุณาระบุเหตุผลที่แก้ไข");
  const balance=total===null?null:total-paid;
  const status=reportedPaid&&!rows.length?"แจ้งว่าจ่ายแล้ว · รอหลักฐาน":total===null?"รอสรุปยอด":balance<0?"ตรวจยอดเกิน":balance===0?"ครบยอด":paid?"จ่ายบางส่วน":"ค้างชำระ";
  return {month,owner,report,note,reportedPaid,total,payments:rows,paid:rows.length?paid:null,
    balance:reportedPaid&&!rows.length?null:balance,status,recordedAt:new Date().toISOString()};
}
async function ledger(rootDir, client, input) {
  const entries = [];
  const url = "/rest/v1/consignment_periods";
  const db = client ? null : openInventoryDatabase(rootDir);
  try {
    if (db) {
      db.exec("CREATE TABLE IF NOT EXISTS consignment_periods(seq INTEGER PRIMARY KEY, entry TEXT NOT NULL)");
      for (const row of db.prepare("SELECT entry FROM consignment_periods ORDER BY seq").all()) entries.push(JSON.parse(row.entry));
    } else {
      while (true) {
        const rows = await supabaseRequest(client, url + "?select=entry&order=seq.asc&limit=500&offset=" + entries.length);
        if (!rows.length) break;
        entries.push(...rows.map(r => r.entry));
      }
    }
    if (input !== undefined) {
      const entry = validate(summarize(entries), input);
      const seq = entries.length + 1;
      const saved = db
        ? db.prepare("INSERT OR IGNORE INTO consignment_periods VALUES (?,?)").run(seq, JSON.stringify(entry)).changes
        : (await supabaseRequest(client, url + "?on_conflict=seq", {
            method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" }, body: { seq, entry }
          })).length;
      check(saved, "ข้อมูลเปลี่ยนแล้ว กรุณาโหลดหน้าใหม่", 409);
      entries.push(entry);
    }
    return summarize(entries);
  } finally { db?.close(); }
}
module.exports = { ledger };
