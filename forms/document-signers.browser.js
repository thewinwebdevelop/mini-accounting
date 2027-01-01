// Who signs this document: the name and position from the company settings, or a name typed
// for this document only. It also shows the account the money goes to, and what is not set up.
(function () {
  const ROLES = {
    reviewer: { label: "ผู้ตรวจเอกสารบัญชี" },
    payer: { label: "ผู้จ่ายเงิน" },
  };
  // Waiting, or approved with names: a document sent before the names were printed has none.
  const WAITING = ["pending_approval", "submitted"];

  const bangkokDay = (value) => value ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Bangkok" }).format(new Date(value)) : "";
  const accountText = (account) => `${account.bankName} · ${account.accountName} · ${account.accountNo ? `เลขที่ ${account.accountNo}` : `ลงท้าย ${account.last4}`}`;

  // It keeps the layout it was sent with.
  const isLegacy = (payload, documentStatus) => WAITING.includes(documentStatus) && !payload.signers;

  function element(tag, props = {}, children = []) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function mount(container, role) {
    const { label } = ROLES[role];
    const field = (id, text) => element("div", { className: "field span-6" }, [
      element("label", { htmlFor: id, textContent: text }),
      element("input", { id, name: id, maxLength: 100, autocomplete: "off" }),
    ]);
    const name = field("signerName", `${label} (แก้เฉพาะใบนี้)`);
    const position = field("signerPosition", `ตำแหน่ง${label} (แก้เฉพาะใบนี้)`);
    const line = (id) => element("p", { id, className: "hint field span-12", hidden: true });
    const [status, account, warnings] = ["signerStatus", "signerAccount", "signerWarnings"].map(line);
    warnings.style.whiteSpace = "pre-line";
    warnings.setAttribute("role", "status");
    container.replaceChildren(element("div", { className: "grid" }, [name, position, status, account, warnings]));
    const inputs = { name: name.querySelector("input"), position: position.querySelector("input") };
    const show = (node, text) => { node.textContent = text; node.hidden = !text; };

    function statusText(payload, documentStatus) {
      const signer = payload.signers?.[role];
      if (isLegacy(payload, documentStatus)) return `เอกสารนี้ส่งก่อนระบบเริ่มพิมพ์ชื่อ${label} ถ้าต้องการให้มีชื่อ ให้ตีกลับแล้วส่งขออนุมัติใหม่`;
      if (!payload.signers || documentStatus === "draft") return WAITING.includes(documentStatus) || documentStatus === "draft"
        ? `เว้นว่างเพื่อใช้ชื่อ${label}จากหน้าข้อมูลบริษัท ระบบใส่ให้เมื่อส่งขออนุมัติ` : "";
      if (!signer) return `ยังไม่ได้ตั้ง${label} ช่องนี้ในเอกสารจะว่าง ให้เจ้าของตั้งในหน้าข้อมูลบริษัท แล้วส่งขออนุมัติใหม่`;
      const printed = `${label}ในเอกสาร: ${signer.name} · ${signer.position}`;
      if (role !== "reviewer") return printed;
      return `${printed} · ${signer.reviewedAt ? `ตรวจแล้ว ${bangkokDay(signer.reviewedAt)}` : "ยังไม่ได้กดตรวจแล้ว วันที่จะว่างไว้ให้เขียนเอง"}`;
    }

    const api = {
      // Only what was typed here. The server adds the names from the settings.
      collect() {
        const typed = { name: inputs.name.value.trim(), position: inputs.position.value.trim() };
        return typed.name || typed.position ? { [role]: typed } : {};
      },
      load(payload = {}, documentStatus = payload.status || "draft") {
        inputs.name.value = payload.signerNames?.[role]?.name || "";
        inputs.position.value = payload.signerNames?.[role]?.position || "";
        // A name is typed before the approval. Read-only, so nobody thinks it will be printed.
        for (const input of Object.values(inputs)) input.readOnly = documentStatus !== "draft" && (!WAITING.includes(documentStatus) || isLegacy(payload, documentStatus));
        show(status, statusText(payload, documentStatus));
        const target = payload.requesterAccount || payload.payeeAccount;
        show(account, documentStatus !== "draft" && target ? `บัญชีรับเงิน: ${accountText(target)}` : "");
        show(warnings, role === "reviewer" && WAITING.includes(documentStatus) && payload.signers && !target
          ? `${payload.requesterName || "ผู้ขอเบิก"} ยังไม่ได้กรอกบัญชีรับเงินในหน้าข้อมูลส่วนตัว` : "");
      },
      // What the server said about the submission, until the page is loaded again.
      warn(list) { if (list?.length) show(warnings, list.join("\n")); },
      // The linked reviewer confirms once, while the document waits.
      canReview: (payload, documentStatus, userId) => WAITING.includes(documentStatus) && !!userId
        && payload?.signers?.reviewer?.userId === userId && !payload.signers.reviewer.reviewedAt,
    };
    api.load();
    return api;
  }

  async function currentUserId() {
    try {
      const response = await fetch("/api/auth/me", { credentials: "same-origin" });
      return response.ok ? (await response.json()).user?.userId || "" : "";
    } catch {
      return "";
    }
  }

  window.DocumentSigners = { mount, currentUserId };
}());
