"use strict";
const el=id=>document.getElementById(id);
const baht=n=>n==null?"—":(n/100).toLocaleString("th-TH",{minimumFractionDigits:2});
const satang=x=>x.value===""?null:Math.round(Number(x.value)*100);
const label=m=>new Date(m+"-01").toLocaleString("th-TH",{month:"long",year:"numeric"});
let state;
function payment(row={}){
  const box=document.createElement("div");
  box.className="payment";
  box.innerHTML='<label>วันโอน<input required type="date"></label><label>ยอดงวดนี้<input required type="number" min=".01" step=".01"></label><label>เลขอ้างอิง<input required></label><label>ไฟล์หรือลิงก์สลิป<input required></label><button type="button">เอาออกจากฉบับนี้</button>';
  const [date,amount,ref,proof]=box.querySelectorAll("input");
  date.value=row.date||"";
  amount.value=row.amount?row.amount/100:"";
  ref.value=row.ref||"";
  proof.value=row.proof||"";
  box.querySelector("button").onclick=()=>box.remove();
  el("payments").append(box);
}
function openMonth(x){
  history.replaceState(null,"",location.pathname+(x?"?month="+x.month:""));
  for(const b of el("list").children)b.setAttribute("aria-pressed",String(b.dataset.month===x?.month));
  el("title").textContent=x?label(x.month)+" · "+x.status:"เพิ่มงวด";
  el("month").disabled=el("owner").disabled=!!x;
  el("month").value=x?.month||"";
  el("owner").value=x?.owner||state.periods[0]?.owner||"";
  el("total").value=x?.total==null?"":x.total/100;
  el("report").value=x?.report||"";
  el("reportedPaid").checked=!!x?.reportedPaid;
  el("note").value=x?.note||"";
  el("payments").replaceChildren();
  x?.payments.forEach(payment);
  el("history").replaceChildren();
  for(const a of state.entries.filter(a=>a.month===x?.month).reverse()){
    const pre=document.createElement("pre");
    pre.textContent=[new Date(a.recordedAt).toLocaleString("th-TH")+" · "+a.status,a.owner+" · ยอด "+baht(a.total)+" บาท · "+a.report,a.note,...a.payments.map(p=>[p.date,baht(p.amount),p.ref,p.proof].join(" · "))].join("\n");
    el("history").append(pre);
  }
}
async function sync(body){
  el("save").disabled=true;
  el("msg").textContent="";
  try{
    const res=await fetch("/api/consignment-periods",body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{cache:"no-store"});
    const data=await res.json();
    if(!res.ok)throw Error(data.error||"ไม่มีสิทธิ์");
    state=data;
    el("list").replaceChildren();
    for(const x of state.periods){
      const b=document.createElement("button");
      b.dataset.month=x.month;
      const values=[label(x.month),x.owner,x.status,baht(x.total),baht(x.paid),baht(x.balance)];
      ["งวด","ผู้ฝากขาย","สถานะ","ยอดตามรายงาน","โอนตามหลักฐาน","คงเหลือ"].forEach((name,i)=>{
        const cell=document.createElement("span"),title=document.createElement("small");
        title.textContent=name;
        cell.append(title,values[i]);
        b.append(cell);
      });
      b.onclick=()=>{openMonth(x);el("editor").scrollIntoView()};
      el("list").append(b);
    }
    const key=body?.month||new URLSearchParams(location.search).get("month");
    openMonth(key?state.periods.find(x=>x.month===key):state.periods[0]);
    if(body)el("msg").textContent="บันทึกทะเบียนแล้ว";
  }catch(e){el("msg").textContent=e.message}
  finally{el("save").disabled=!state}
}
el("plus").onclick=()=>payment();
el("add").onclick=()=>{if(state)openMonth()};
el("editor").onsubmit=e=>{
  e.preventDefault();
  const payments=Array.from(document.querySelectorAll(".payment"),box=>{
    const [date,amount,ref,proof]=box.querySelectorAll("input");
    return {date:date.value,amount:satang(amount),ref:ref.value,proof:proof.value};
  });
  sync({revision:state.revision,month:el("month").value,owner:el("owner").value,report:el("report").value,total:satang(el("total")),note:el("note").value,reportedPaid:el("reportedPaid").checked,payments});
};
sync();
