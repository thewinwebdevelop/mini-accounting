(() => {
  const byId = id => document.getElementById(id);
  const apiRoot = "/api/consignment-costs";
  const candidate = new URLSearchParams(location.search).get("report") || "";
  const reportId = /^[\w-]{8,150}$/.test(candidate) ? candidate : "";
  const reportEndpoint = `${apiRoot}/reports/${reportId}`;
  const editForm = byId("editCostForm");
  const money = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  let catalog = [];
  let pendingImport = [];
  let busy = false;

  async function api(path, data) {
    const headers = { Accept: "application/json" };
    const options = { headers };
    if (data !== undefined) {
      options.method = "POST";
      options.body = JSON.stringify(data);
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(path, options);
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "ดำเนินการไม่สำเร็จ");
    return body;
  }

  function status(text, kind = "") {
    const box = byId("costStatus");
    box.textContent = text;
    box.className = `status-box cost-status active ${kind}`;
  }

  function run(button, action) {
    return async event => {
      event?.preventDefault();
      if (busy) return;
      busy = true;
      if (button) button.disabled = true;
      try { await action(); }
      catch (error) { status(error.message, "error"); }
      finally {
        if (button) button.disabled = false;
        busy = false;
      }
    };
  }

  function appendCell(row, label, value, className = "") {
    const cell = row.insertCell();
    cell.dataset.label = label;
    cell.className = className;
    cell.textContent = value;
    return cell;
  }

  function addIdentity(row, item) {
    appendCell(row, "ชื่อสินค้า", item.productName);
    appendCell(row, "ตัวเลือก SKU", item.sku || "ไม่ระบุ");
    appendCell(row, "ชื่อตัวเลือก", item.optionName || "ไม่ระบุ");
  }

  function renderCatalog() {
    const query = byId("catalogSearch").value.trim().toLowerCase();
    const entries = catalog.filter(item => [item.productName, item.sku, item.optionName, item.parentSku].some(value => value.toLowerCase().includes(query)));
    const tbody = byId("costRows");
    tbody.replaceChildren();
    byId("catalogCount").textContent = `${entries.length.toLocaleString()} รายการ`;
    for (const item of entries) {
      const row = tbody.insertRow();
      addIdentity(row, item);
      appendCell(row, "ต้นทุน (บาท)", money.format(item.unitCost), "number");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button secondary small";
      button.textContent = "แก้ไข";
      button.addEventListener("click", () => {
        for (const name of ["productName", "sku", "optionName", "parentSku", "unitCost"]) editForm.elements[name].value = item[name];
        editForm.elements.sku.readOnly = true;
        editForm.elements.productName.readOnly = !item.sku;
        editForm.elements.optionName.readOnly = !item.sku;
        byId("cancelEdit").hidden = false;
        byId("unitCost").focus();
      });
      appendCell(row, "แก้ไข", "").append(button);
    }
  }

  async function refreshCatalog() {
    const result = await api(apiRoot);
    catalog = result.items;
    renderCatalog();
  }

  function resetEdit() {
    editForm.reset();
    for (const field of editForm.querySelectorAll("input")) field.readOnly = false;
    byId("cancelEdit").hidden = true;
  }

  function renderReport(report) {
    const reportSummary = byId("reportSummary");
    byId("reportControls").hidden = false;
    byId("viewReport").href = report.url;
    byId("syncReport").hidden = report.closed;
    byId("closeReport").hidden = report.closed || !report.synced || report.missing.length > 0;
    byId("missingForm").hidden = report.closed || !report.missing.length;
    reportSummary.textContent = report.closed ? "ต้นทุนของรายงานถูกบันทึกไว้แล้ว" : report.registered
      ? `ยังขาดต้นทุน ${report.missing.length.toLocaleString()} รายการ`
      : "ดึงต้นทุนจากฐานข้อมูลเพื่อเริ่มตรวจรายงานนี้";
    const tbody = byId("missingRows");
    tbody.replaceChildren();
    for (const item of report.missing) {
      const row = tbody.insertRow();
      addIdentity(row, item);
      const input = document.createElement("input");
      input.className = "cost-input";
      input.type = "number";
      input.min = "0";
      input.max = "9999999.99";
      input.step = "0.01";
      input.dataset.key = item.key;
      input.setAttribute("aria-label", `ต้นทุน ${item.productName} ${item.optionName}`.trim());
      appendCell(row, "ต้นทุน (บาท)", "").append(input);
    }
    if (report.closed) status("ปิดรายงานแล้ว", "success");
    else if (report.syncing) status("รายงานกำลังซิงก์ กรุณารอสักครู่");
    else if (report.syncFailed || (report.registered && !report.synced)) {
      status("บันทึกข้อมูลแล้ว แต่ซิงก์ไม่สำเร็จ กรุณากดดึงต้นทุนเข้ารายงานอีกครั้ง", "error");
    } else if (report.synced) status("อัปเดต Google Sheet แล้ว", "success");
  }

  function showImport(result) {
    pendingImport = result.items;
    const tbody = byId("previewRows");
    tbody.replaceChildren();
    for (const item of pendingImport) {
      const row = tbody.insertRow();
      addIdentity(row, item);
      appendCell(row, "ต้นทุน (บาท)", money.format(item.unitCost), "number");
    }
    const existing = new Set(catalog.map(item => item.key));
    const updates = pendingImport.filter(item => existing.has(item.key)).length;
    byId("importSummary").textContent = `แท็บ ${result.tab} · สินค้าใหม่ ${pendingImport.length - updates} รายการ · อัปเดตต้นทุนเดิม ${updates} รายการ`;
    byId("importPreview").hidden = false;
  }

  byId("catalogSearch").addEventListener("input", renderCatalog);
  byId("cancelEdit").addEventListener("click", resetEdit);
  editForm.addEventListener("submit", run(editForm.querySelector("[type=submit]"), async () => {
    await api(apiRoot, { items: [Object.fromEntries(new FormData(editForm))] });
    resetEdit();
    await refreshCatalog();
    status("บันทึกต้นทุนแล้ว", "success");
  }));

  const importForm = byId("importForm");
  importForm.addEventListener("input", () => { byId("importPreview").hidden = true; pendingImport = []; });
  importForm.addEventListener("submit", run(importForm.querySelector("[type=submit]"), async () => {
    byId("importPreview").hidden = true;
    showImport(await api(`${apiRoot}/import-preview`, Object.fromEntries(new FormData(importForm))));
  }));
  byId("commitImport").addEventListener("click", run(byId("commitImport"), async () => {
    await api(apiRoot, { items: pendingImport });
    pendingImport = [];
    byId("importPreview").hidden = true;
    await refreshCatalog();
    status("บันทึกรายการนำเข้าแล้ว", "success");
  }));

  byId("openReportForm").addEventListener("submit", run(null, () => {
    const url = new URL(byId("reportLink").value);
    const result = url.pathname.match(/^\/spreadsheets\/d\/([\w-]{8,150})(?:\/|$)/);
    if (url.protocol !== "https:" || url.hostname !== "docs.google.com" || !result) throw new Error("กรุณาระบุลิงก์ Google Sheet ของรายงาน Shopee");
    location.href = `/consignment-costs?report=${encodeURIComponent(result[1])}`;
  }));
  byId("syncReport").addEventListener("click", run(byId("syncReport"), async () => {
    renderReport(await api(`${reportEndpoint}/sync`, {}));
  }));
  byId("closeReport").addEventListener("click", run(byId("closeReport"), async () => {
    renderReport(await api(`${reportEndpoint}/close`, {}));
  }));
  const missingForm = byId("missingForm");
  missingForm.addEventListener("submit", run(missingForm.querySelector("[type=submit]"), async () => {
    const items = [...missingForm.querySelectorAll("[data-key]")].filter(input => input.value !== "")
      .map(input => ({ key: input.dataset.key, unitCost: input.value }));
    if (!items.length) throw new Error("กรุณากรอกต้นทุนอย่างน้อยหนึ่งรายการ");
    renderReport(await api(`${reportEndpoint}/fill`, { items }));
    await refreshCatalog();
  }));

  async function init() {
    await refreshCatalog();
    if (reportId) {
      byId("reportLink").value = `https://docs.google.com/spreadsheets/d/${reportId}/edit`;
      renderReport(await api(reportEndpoint));
    }
  }
  init().catch(error => status(error.message, "error"));
})();
