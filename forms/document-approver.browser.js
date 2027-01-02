// The owner's sections of /company-settings. They stay hidden for everyone
// else, because the API refuses them.
(() => {
  const $ = selector => document.querySelector(selector);
  const form = $("#approverForm");
  const fields = form.elements;
  let state;
  let editingId = "";
  const signerForm = $("#signerForm");
  const signerFields = signerForm.elements;
  let editingSignerId = "";

  function show(target, text, error = false) {
    target.className = `message${error ? " error" : ""}`;
    target.textContent = text;
  }
  function element(tag, properties = {}, ...children) {
    const node = Object.assign(document.createElement(tag), properties);
    node.append(...children);
    return node;
  }
  async function request(url, body) {
    const response = await fetch(url, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error || "ทำรายการไม่สำเร็จ"), { status: response.status });
    return result;
  }

  const kindLabels = kinds => kinds.map(kind => state.documentKinds.find(item => item.kind === kind)?.label || kind).join(", ");
  const personLabel = type => state.signerRoles.find(item => item.role === type)?.label || "ผู้อนุมัติ";
  const period = approver => `ตั้งแต่ ${approver.startDate}${approver.endDate ? ` ถึง ${approver.endDate}` : " ไม่มีวันสิ้นสุด"}`;
  const describe = approver => `${approver.name} ตำแหน่ง ${approver.position} (บัญชี ${approver.accountName}) ${period(approver)} สำหรับ ${kindLabels(approver.documentKinds)}`;

  function historyText(entry) {
    const change = entry.type === "position" ? `เพิ่มตำแหน่ง "${entry.label}"`
      : !entry.before ? `เพิ่ม${personLabel(entry.type)}: ${describe(entry.after)}`
        : !entry.after ? `ลบ${personLabel(entry.type)}: ${describe(entry.before)}`
          : `แก้${personLabel(entry.type)} จาก ${describe(entry.before)} เป็น ${describe(entry.after)}`;
    return `${new Date(entry.changedAt).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" })} ${entry.changedByName}: ${change}`;
  }

  const kindInputs = () => [...form.querySelectorAll('[name="documentKinds"]')];
  const countKinds = () => { $("#approverKindCount").textContent = `เลือก ${kindInputs().filter(input => input.checked).length} จาก ${kindInputs().length} ประเภท`; };
  function checkKinds(isChecked) {
    for (const input of kindInputs()) input.checked = isChecked(input.value);
    countKinds();
  }

  // An empty form adds an approver; with one it changes that approver.
  function fillForm(approver) {
    editingId = approver?.id || "";
    for (const name of ["name", "position", "userId", "endDate"]) fields[name].value = approver?.[name] || "";
    fields.startDate.value = approver?.startDate || state.today;
    checkKinds(kind => Boolean(approver?.documentKinds.includes(kind)));
    $("#approverFormTitle").textContent = editingId ? `แก้ไขผู้อนุมัติ: ${approver.name}` : "เพิ่มผู้อนุมัติ";
    $("#cancelApproverEdit").hidden = !editingId;
  }

  function approverCard(approver) {
    const status = approver.startDate > state.today ? "ยังไม่เริ่มสิทธิ์" : approver.endDate && approver.endDate < state.today ? "หมดสิทธิ์แล้ว" : "มีสิทธิ์อยู่";
    const button = (textContent, onclick) => element("button", { className: "button secondary", type: "button", textContent, ariaLabel: `${textContent} ${approver.name}`, onclick });
    return element("div", { className: "approver" },
      element("strong", { textContent: approver.name }),
      element("p", { textContent: `ตำแหน่ง ${approver.position}` }),
      element("p", { textContent: `บัญชี ${approver.accountName}` }),
      element("p", { textContent: kindLabels(approver.documentKinds) }),
      element("p", { textContent: `${period(approver)} (${status})` }),
      element("div", { className: "actions" },
        button("แก้ไข", () => { fillForm(approver); fields.name.focus(); }),
        button("ลบ", () => {
          if (confirm(`ลบ ${approver.name} ออกจากผู้มีสิทธิ์อนุมัติ? ถ้าเอกสารประเภทใดไม่เหลือผู้อนุมัติ ระบบจะใช้สิทธิ์ตามบทบาทและเว้นชื่อผู้อนุมัติ`)) {
            save("/api/document-approvers", { id: approver.id, approver: null }, $("#approverMessage"), "ลบผู้อนุมัติแล้ว");
          }
        })));
  }

  // The accounts and document kinds on offer depend on the chosen duty.
  function fillSignerRole(role, signer) {
    const duty = state.signerRoles.find(item => item.role === role);
    signerFields.role.value = duty.role;
    signerFields.userId.replaceChildren(element("option", { value: "", textContent: "เลือกบัญชี" }),
      ...duty.users.map(user => element("option", { value: user.userId, textContent: `${user.displayName || user.userId} (${user.role})` })));
    signerFields.userId.value = signer?.userId || "";
    $("#signerKinds").replaceChildren(...duty.documentKinds.map(({ kind, label }) => element("label", { className: "check" },
      element("input", { type: "checkbox", name: "signerKinds", value: kind, checked: !signer?.documentKinds || signer.documentKinds.includes(kind) }), label)));
  }
  function fillSignerForm(signer) {
    editingSignerId = signer?.id || "";
    for (const name of ["name", "position", "endDate"]) signerFields[name].value = signer?.[name] || "";
    signerFields.startDate.value = signer?.startDate || state.today;
    fillSignerRole(signer?.role || "reviewer", signer);
    signerFields.role.disabled = Boolean(editingSignerId);
    $("#signerFormTitle").textContent = editingSignerId ? `แก้ไข${personLabel(signer.role)}: ${signer.name}` : "เพิ่มผู้ตรวจหรือผู้จ่ายเงิน";
    $("#cancelSignerEdit").hidden = !editingSignerId;
  }
  const signerInput = () => ({
    ...Object.fromEntries(["name", "position", "userId", "startDate", "endDate"].map(name => [name, signerFields[name].value])),
    documentKinds: [...signerForm.querySelectorAll('[name="signerKinds"]')].filter(input => input.checked).map(input => input.value),
  });
  function signerCard(signer) {
    const label = personLabel(signer.role);
    const status = signer.startDate > state.today ? "ยังไม่เริ่ม" : signer.endDate && signer.endDate < state.today ? "สิ้นสุดแล้ว" : "ใช้อยู่";
    const button = (textContent, onclick) => element("button", { className: "button secondary", type: "button", textContent, ariaLabel: `${textContent}${label} ${signer.name}`, onclick });
    return element("div", { className: "approver signer" },
      element("strong", { textContent: `${label}: ${signer.name}` }),
      element("p", { textContent: `ตำแหน่ง ${signer.position}` }),
      element("p", { textContent: `บัญชี ${signer.accountName}` }),
      element("p", { textContent: kindLabels(signer.documentKinds) }),
      element("p", { textContent: `${period(signer)} (${status})` }),
      element("div", { className: "actions" },
        button("แก้ไข", () => { fillSignerForm(signer); signerFields.name.focus(); }),
        button("ลบ", () => {
          if (confirm(`ลบ ${signer.name} ออกจาก${label}? เอกสารชุดรายเดือนจะส่งอนุมัติไม่ได้จนกว่าจะตั้ง${label}ใหม่`)) {
            save("/api/document-approvers", { id: signer.id, role: signer.role, signer: null }, $("#signerMessage"), `ลบ${label}แล้ว`);
          }
        })));
  }

  function render(next) {
    state = next;
    $("#signerList").replaceChildren(...(state.signers.length ? state.signers.map(signerCard)
      : [element("p", { textContent: "ยังไม่ได้กำหนดผู้ตรวจและผู้จ่ายเงิน" })]));
    signerFields.role.replaceChildren(...state.signerRoles.map(({ role, label }) => element("option", { value: role, textContent: label })));
    $("#approverList").replaceChildren(...(state.approvers.length ? state.approvers.map(approverCard)
      : [element("p", { textContent: "ยังไม่ได้กำหนดผู้อนุมัติ ระบบใช้สิทธิ์ตามบทบาทและเว้นชื่อผู้อนุมัติไว้" })]));
    fields.userId.replaceChildren(element("option", { value: "", textContent: "เลือกบัญชี" }),
      ...state.users.map(user => element("option", { value: user.userId, textContent: `${user.displayName || user.userId} (${user.role})` })));
    $("#approverKinds").replaceChildren(...state.documentKinds.map(({ kind, label }) => element("label", { className: "check" },
      element("input", { type: "checkbox", name: "documentKinds", value: kind }), label)));
    const positions = state.positions.filter(item => item.status === "active");
    $("#positionOptions").replaceChildren(...positions.map(item => element("option", { value: item.label })));
    $("#positionList").replaceChildren(...positions.map(item => element("li", { textContent: item.label })));
    $("#approverHistory").replaceChildren(...(state.history.length ? state.history.map(entry => element("li", { textContent: historyText(entry) }))
      : [element("li", { textContent: "ยังไม่มีการแก้ไข" })]));
    for (const id of ["#approverPanel", "#signerPanel", "#positionPanel", "#approverHistoryPanel"]) $(id).hidden = false;
  }

  const approverInput = () => ({
    ...Object.fromEntries(["name", "position", "userId", "startDate", "endDate"].map(name => [name, fields[name].value])),
    documentKinds: kindInputs().filter(input => input.checked).map(input => input.value),
  });

  async function save(url, body, target, done) {
    show(target, "กำลังบันทึก...");
    try {
      const next = await request(url, { revision: state.revision, ...body });
      // Only the form that was saved is emptied. What was typed in the other stays.
      const typed = "approver" in body ? null : { ...approverInput(), id: editingId };
      const typedSigner = "signer" in body ? null : { ...signerInput(), role: signerFields.role.value, id: editingSignerId };
      render(next);
      fillForm(typed);
      fillSignerForm(typedSigner);
      show(target, done);
      return true;
    } catch (error) {
      show(target, error.message, true);
      return false;
    }
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    save("/api/document-approvers", { ...(editingId ? { id: editingId } : {}), approver: approverInput() }, $("#approverMessage"), "บันทึกผู้อนุมัติแล้ว");
  });
  signerForm.addEventListener("submit", event => {
    event.preventDefault();
    const role = signerFields.role.value;
    save("/api/document-approvers", { ...(editingSignerId ? { id: editingSignerId } : {}), role, signer: signerInput() }, $("#signerMessage"), `บันทึก${personLabel(role)}แล้ว`);
  });
  signerFields.role.addEventListener("change", () => fillSignerRole(signerFields.role.value, { userId: signerFields.userId.value }));
  $("#cancelSignerEdit").addEventListener("click", () => fillSignerForm(null));
  $("#approverKinds").addEventListener("change", countKinds);
  $("#checkAllKinds").addEventListener("click", () => checkKinds(() => true));
  $("#clearKinds").addEventListener("click", () => checkKinds(() => false));
  $("#cancelApproverEdit").addEventListener("click", () => fillForm(null));
  $("#positionForm").addEventListener("submit", async event => {
    event.preventDefault();
    const input = event.target.elements.label;
    if (await save("/api/company-positions", { label: input.value }, $("#positionMessage"), "เพิ่มตำแหน่งแล้ว")) input.value = "";
  });

  request("/api/document-approvers").then(next => { render(next); fillForm(null); fillSignerForm(null); }).catch(error => {
    if ([401, 403, 404].includes(error.status)) return;
    $("#approverPanel").hidden = false;
    form.hidden = true;
    show($("#approverMessage"), error.message, true);
  });
})();
