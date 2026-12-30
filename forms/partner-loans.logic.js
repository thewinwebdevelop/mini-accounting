const { openInventoryDatabase } = require("./inventory-db.logic.js");
const { supabaseRequest } = require("./supabase.logic.js");

function check(ok, message, statusCode = 400) {
  if (!ok) throw Object.assign(new Error(message), { statusCode });
}

function summarize(entries) {
  let balance = 0;
  const months = new Map();
  for (const entry of entries) {
    const { kind, date, amount, month } = entry;
    if (kind === "borrow") balance += amount;
    if (kind === "profit") months.set(date, { profit: amount, paid: 0 });
    if (kind === "pay") {
      balance -= amount;
      months.get(month).paid += amount;
    }
  }
  let available = balance;
  const schedule = [...months.keys()].sort().map(month => {
    const { profit, paid } = months.get(month);
    const remaining = Math.max(0, Math.round(profit * 3 / 10) - paid);
    const eligible = entries.reduce((sum, e) => sum +
      (e.kind === "borrow" && e.date.slice(0,7) <= month ? e.amount :
        e.kind === "pay" && e.month <= month ? -e.amount : 0), 0);
    const due = Math.min(available, remaining, Math.max(0, eligible - (balance - available)));
    available -= due;
    return { month, profit, paid, due };
  });
  return { entries, balance, schedule };
}

function validate(state, input) {
  const { kind, date, amount, month, revision } = input || {};
  check(revision === state.entries.length, "ข้อมูลเปลี่ยนแล้ว กรุณาโหลดหน้าใหม่", 409);
  check(Number.isSafeInteger(amount) && Math.abs(amount) <= 1e12, "จำนวนเงินไม่ถูกต้อง");
  if (kind === "profit") {
    check(typeof date === "string" && /^\d{4}-(0[1-9]|1[012])$/.test(date) && date >= "2027-01", "เริ่มงวดมกราคม 2570");
    const row = state.schedule.find(r => r.month === date);
    check(!row?.paid && row?.profit !== amount, "งวดนี้ชำระแล้วหรือข้อมูลซ้ำ");
    return { kind, date, amount };
  }
  check(typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date) &&
    Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date), "วันที่ไม่ถูกต้อง");
  check(amount > 0 && ["borrow","pay"].includes(kind), "กรุณาระบุยอดบวก");
  if (kind === "borrow") {
    check(Number.isSafeInteger(state.balance + amount), "ยอดเกินขอบเขต");
    return { kind, date, amount };
  }
  const row = state.schedule.find(r => r.month === month);
  check(typeof month === "string" && row && amount <= row.due, "ยอดคืนเกินยอดที่ต้องชำระ");
  const end = new Date(month + "-01");
  end.setUTCMonth(end.getUTCMonth()+1, 0);
  check(date >= end.toISOString().slice(0,10), "ต้องคืนตั้งแต่วันสิ้นงวด");
  return { kind, date, amount, month };
}

async function ledger(rootDir, client, input) {
  const entries = [];
  const url = "/rest/v1/partner_loans";
  const db = client ? null : openInventoryDatabase(rootDir);
  try {
    if (db) {
      db.exec("CREATE TABLE IF NOT EXISTS partner_loans(seq INTEGER PRIMARY KEY, entry TEXT NOT NULL)");
      for (const row of db.prepare("SELECT entry FROM partner_loans ORDER BY seq").all()) entries.push(JSON.parse(row.entry));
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
        ? db.prepare("INSERT OR IGNORE INTO partner_loans VALUES (?,?)").run(seq, JSON.stringify(entry)).changes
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

// One row per cash movement. Monthly profit revisions are not cash receipts.
function loanCsv({ entries }) {
  const rows = [["ลำดับบันทึก","วันที่","รายการ","งวดที่คืน","รับกู้ (บาท)","คืนจริง (บาท)","เงินต้นคงเหลือตามลำดับบันทึก (บาท)"]];
  let balance = 0;
  const baht = amount => (amount / 100).toFixed(2);
  entries.forEach(({kind,date,amount,month}, index) => {
    if (kind === "profit") return;
    const receipt = kind === "borrow";
    balance += receipt ? amount : -amount;
    rows.push([index+1,date,receipt ? "รับเงินกู้จากหุ้นส่วน" : "คืนเงินต้น",month || "",
      baht(receipt ? amount : 0), baht(receipt ? 0 : amount), baht(balance)]);
  });
  return "\uFEFF" + rows.map(row => row.join(",")).join("\r\n") + "\r\n";
}
module.exports.loanCsv = loanCsv;
