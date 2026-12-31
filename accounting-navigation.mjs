// The public menu contains only local routes. Resolve private links after authorization.
const links = [
  ["ระบบฝากขาย", [
    ["/consignment-costs", "ต้นทุนสินค้าฝากขาย"],
    ["/consignment-periods", "ทะเบียนฝากขายรายเดือน"],
    ["/lucky-consignment", "ฝากขายลัคกี้"],
    ["/lucky-checklist", "Checklist งานค้าง"],
  ]],
  ["ระบบบัญชี", [
    ["/accounting-files", "เอกสารบัญชีรายปี"],
    ["/partner-loans", "เงินกู้ยืมจากหุ้นส่วน"],
    ["/google-drive", "ตั้งค่า Google Drive"],
  ]],
];

const groups = links.map(([title,items]) => `<div class="menu-group">
  <div class="menu-group-title">${title}</div>
  ${items.map(([url,label]) => `<a class="menu-item" href="${url}">${label}</a>`).join("\n")}
</div>`).join("\n");

export function withAccountingMenu(html) {
  if (html.includes("<shopee-header ")) {
    return html.replace("</shopee-header>", `<template>${groups}</template></shopee-header>`);
  }
  return html.replace(/(<nav class="menu-panel"[^>]*>)([\s\S]*?)<\/nav>/, (_,start,body) => {
    const rest = body.replace(/<a class="menu-item" href="\/(?:consignment-costs|consignment-periods|partner-loans|google-drive)">[^<]*<\/a>/g,"");
    return start + groups + rest + "</nav>";
  });
}

const folders = [
  ["2570","18co-8jLfcNcNrLL5xLvYwJa90VcfiZIR","15A9TJXxW-myyRjp2dgOqFOMSLkr-Ksdp","1ojV-HZoS7XP8EJc1gCX8PR81toMOalXFmt8Q01IbGf0"],
  ["2569","1dPyOJHTCBp3zlb21WTwKW8Xj_f_YL5wP","1s7ZPH4dk0orLL-QgWKuAhZR6q-P4-Leu","1Jxq9btpsx_TdVUmQ3Tv8SnMIvdk-TDdKQwIIbtpsg7I"],
];
const drive = id => "https://drive.google.com/drive/folders/" + id;
const sheet = id => "https://docs.google.com/spreadsheets/d/" + id + "/edit";
const checklist = sheet("1yFJfu-LuAmZAoUNThYM6xkMxotPF_aRTe1wxY2voDkc") + "#gid=25690811";
const sections = new Map([
  ["/accounting-files", ["เอกสารบัญชีรายปี", "เลือกปีบัญชีเพื่อเปิดแฟ้มของห้างฯ ใน Google Drive",
    [...folders.map(([year,id]) => ["เอกสารบัญชี ปี "+year,drive(id)]),
      ["เอกสารทุกปี",drive("1OmJr0tYf-wMHTAhffyImnS-qkT6yxiMG")]]]],
  ["/lucky-consignment", ["ฝากขายลัคกี้", "บริษัท ลัคกี้ เอ็มเอส จำกัด",
    [["Checklist งานค้าง","/lucky-checklist"],...folders.flatMap(([year,,id,ledger]) =>
      [["ทะเบียนคุมยอดรวม ปี "+year,sheet(ledger)],["แฟ้มฝากขาย ปี "+year,drive(id)]])]]],
  ["/lucky-checklist", ["Checklist งานค้าง","เลือกเปิดเช็กลิสต์ใน Google Sheets เพื่อดูและติ๊กงานล่าสุด",
    [["ลัคกี้ • สิงหาคม – พฤศจิกายน 2569",checklist],
      ["แฟ้มรอบธันวาคม 2569",drive("1qOWpxR7_WNtqbq9T9I3ZlBgNp-HIx7--")],
      ["ดูรอบอื่นในแฟ้มฝากขายลัคกี้","/lucky-consignment"]]]],
]);
export const accountingRoutes = [...sections.keys()];
export function accountingPage(route) {
  const [title,description,items] = sections.get(route);
  return `<!doctype html><html lang="th"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} • Sweet House</title>
<style>
body{margin:0;background:#f4f7f6;color:#16394c;font:16px/1.6 system-ui}
main{max-width:640px;margin:5vh auto;padding:1rem}h1{font-size:clamp(24px,5vw,34px);margin:24px 0 4px}
p{margin:0 0 24px;color:#475e69}a{color:#086956;text-decoration:none}
nav a{display:flex;gap:10px;justify-content:space-between;padding:17px;margin:10px 0;background:white;border:1px solid #d3e4df;border-radius:12px;font-weight:600}
nav a:hover,nav a:focus-visible{border-color:#086956;background:#e9f5f1}
</style><main><a href="/">← หน้าหลัก Sweet House</a><h1>${title}</h1><p>${description}</p><nav>
${items.map(([label,url])=>`<a href="${url}"${url.startsWith("https:")?' target="_blank" rel="noopener noreferrer"':""}>${label}<span aria-hidden="true">${url.startsWith("https:")?"↗":"→"}</span></a>`).join("")}
</nav></main></html>`;
}
