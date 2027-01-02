// Asks before submitting an expense that looks like an earlier one, and shows the
// approver what the submitter was told.
(function exposeExpenseDuplicate(root) {
  "use strict";

  const DETAILS = [["vendorName", "ผู้ขาย"], ["billNo", "เลขบิล"], ["date", "วันที่"], ["amount", "ยอด"]];

  function matchLine(document, match) {
    const item = document.createElement("li");
    const label = document.createElement("strong");
    label.textContent = match.label || match.id;
    const details = DETAILS.filter(([key]) => match[key]).map(([key, name]) => `${name} ${match[key]}`);
    item.append(label, details.length ? ` · ${details.join(" · ")}` : "");
    return item;
  }

  function matchList(document, matches) {
    const list = document.createElement("ul");
    list.append(...matches.map((match) => matchLine(document, match)));
    return list;
  }

  function ask(matches) {
    const { document } = root;
    const dialog = document.createElement("dialog");
    dialog.id = "expenseDuplicateDialog";
    dialog.setAttribute("aria-labelledby", "expenseDuplicateTitle");
    dialog.style.cssText = "max-width:min(560px,92vw);padding:20px;border:1px solid #d5dde6;border-radius:10px;line-height:1.6";
    const title = document.createElement("h2");
    title.id = "expenseDuplicateTitle";
    title.textContent = "บิลนี้อาจเคยเบิกแล้ว";
    const text = document.createElement("p");
    text.textContent = "ตรวจรายการเดิมด้านล่างก่อน ถ้าไม่ใช่บิลเดียวกัน ให้กดส่งต่อ ผู้อนุมัติจะเห็นคำเตือนนี้ด้วย";
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap";
    const button = (label, kind, value) => {
      const element = document.createElement("button");
      element.type = "button";
      element.className = `button ${kind}`;
      element.textContent = label;
      element.addEventListener("click", () => dialog.close(value));
      return element;
    };
    actions.append(button("กลับไปตรวจสอบ", "secondary", ""), button("ไม่ซ้ำ ส่งต่อ", "primary", "send"));
    dialog.append(title, text, matchList(document, matches), actions);
    document.body.append(dialog);
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => { dialog.remove(); resolve(dialog.returnValue === "send"); }, { once: true });
      dialog.showModal();
    });
  }

  // `post(confirmedDuplicateIds)` sends the document. Returns its response and JSON body;
  // `cancelled` tells that the user went back to check.
  async function submit(post) {
    let confirmed = [];
    for (;;) {
      const response = await post(confirmed);
      const result = await response.json();
      if (response.ok || result.code !== "EXPENSE_DUPLICATE" || !Array.isArray(result.duplicates)) return { response, result };
      if (!(await ask(result.duplicates))) return { response, result, cancelled: true };
      confirmed = [...new Set([...confirmed, ...result.duplicates.map((match) => match.id)])];
    }
  }

  function renderNotice(form, check) {
    const { document } = root;
    document.querySelector("#expenseDuplicateNotice")?.remove();
    if (!check?.matches?.length) return;
    const notice = document.createElement("section");
    notice.id = "expenseDuplicateNotice";
    notice.setAttribute("role", "alert");
    notice.style.cssText = "padding:12px 16px;border:1px solid #fcd34d;border-radius:8px;background:#fffbeb;color:#92400e;line-height:1.6";
    const title = document.createElement("strong");
    title.textContent = "เตือนบิลซ้ำ: เอกสารนี้อาจเคยเบิกแล้ว";
    const by = document.createElement("div");
    by.textContent = `ผู้ส่งยืนยันว่าไม่ซ้ำ: ${check.confirmedBy || "-"}`;
    notice.append(title, matchList(document, check.matches), by);
    form.prepend(notice);
  }

  root.ExpenseDuplicate = { submit, renderNotice };
})(typeof window === "undefined" ? globalThis : window);
