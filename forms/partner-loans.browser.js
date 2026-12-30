const get = id => document.getElementById(id);
const money = n => (n/100).toLocaleString("en-US", {minimumFractionDigits:2});
let revision;
function row(table, values) {
  const tr = get(table).insertRow();
  for (const value of values) tr.insertCell().textContent = value;
}
function render({entries, balance, schedule}) {
  revision = entries.length;
  get("balance").textContent = money(balance);
  const select = get("pay").elements.month;
  select.replaceChildren();
  get("history").replaceChildren();
  get("schedule").replaceChildren();
  for (const {month,profit,paid,due} of schedule) {
    const end = new Date(month + "-01");
    end.setUTCMonth(end.getUTCMonth()+1,0);
    const late = new Date(end);
    late.setUTCDate(late.getUTCDate()+10);
    row("schedule",[end.toISOString().slice(0,10),late.toISOString().slice(0,10),money(profit),money(paid),money(due)]);
    if (due) select.add(new Option(month,month));
  }
  const labels = {profit:"กำไรก่อนภาษี",borrow:"รับเงินกู้",pay:"คืนงวด "};
  for (const e of entries.reverse()) row("history",[e.date,labels[e.kind]+(e.month || ""),money(e.amount)]);
}
async function refresh(form) {
  const buttons = document.querySelectorAll("button");
  buttons.forEach(b => b.disabled = true);
  get("message").textContent = "";
  try {
    let options;
    if (form) {
      const data = Object.fromEntries(new FormData(form));
      options = {method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({...data,amount:Math.round(Number(data.amount)*100),kind:form.id,revision})};
    }
    const response = await fetch("/api/partner-loans",options);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    render(result);
    if (form) form.elements.amount.value = "";
  } catch (error) {
    get("message").textContent = error.message;
  } finally {
    buttons.forEach(b => b.disabled = revision === undefined);
    get("pay").querySelector("button").disabled = !get("pay").elements.month.value;
  }
}
for (const form of document.forms) form.onsubmit = event => {
  event.preventDefault();
  refresh(form);
};
refresh();
