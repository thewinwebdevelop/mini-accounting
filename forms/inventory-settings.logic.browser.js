window.addEventListener("DOMContentLoaded", () => {
  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function formPayload(form) {
    return Object.fromEntries(new FormData(form).entries());
  }

  async function api(route, options = {}) {
    const response = await fetch(route, {
      ...options,
      headers: {
        "content-type": "application/json",
        ...(options.headers || {}),
      },
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "บันทึกข้อมูลไม่สำเร็จ");
    return result;
  }

  function statusLabel(status) {
    return status === "inactive" ? "ปิดใช้" : "ใช้งาน";
  }

  function renderStatus(status) {
    const css = status === "inactive" ? "status-pill inactive" : "status-pill";
    return `<span class="${css}">${statusLabel(status)}</span>`;
  }

  // The category list and the shop list are edited the same way.
  function setupList({ prefix, route, key, refreshId, cancelId, label, empty, saved }) {
    let items = [];
    const form = document.querySelector(`#${prefix}Form`);
    const rows = document.querySelector(`#${prefix}Rows`);
    const statusBox = document.querySelector(`#${prefix}StatusBox`);
    const submitLabel = document.querySelector(`#${prefix}SubmitLabel`);

    function setStatus(message, kind = "") {
      statusBox.className = `status-box active ${kind}`;
      statusBox.textContent = message;
    }

    function clearStatus() {
      statusBox.className = "status-box";
      statusBox.textContent = "";
    }

    function resetForm() {
      form.reset();
      form.elements.id.value = "";
      form.elements.status.value = "active";
      submitLabel.textContent = `บันทึก${label}`;
    }

    function fillForm(item) {
      for (const name of ["id", "name", "sortOrder", "status"]) form.elements[name].value = item[name];
      submitLabel.textContent = "บันทึกการแก้ไข";
      form.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    async function refresh() {
      items = (await api(`${route}?includeInactive=1`))[key];
      rows.innerHTML = items.map((item) => `
        <tr>
          <td>${escapeHtml(item.name)}</td>
          <td class="number">${item.sortOrder}</td>
          <td>${renderStatus(item.status)}</td>
          <td><button class="icon-button" type="button" title="แก้ไข${label}" data-edit-${prefix}="${item.id}">✎</button></td>
        </tr>
      `).join("") || `<tr><td colspan="4">${empty}</td></tr>`;
    }

    const refreshOrReport = () => refresh().catch((error) => setStatus(error.message, "error"));

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      clearStatus();
      try {
        const { id, ...payload } = formPayload(form);
        await api(id ? `${route}/${encodeURIComponent(id)}` : route, { method: id ? "PUT" : "POST", body: JSON.stringify(payload) });
        resetForm();
        await refresh();
        setStatus(saved, "success");
      } catch (error) {
        setStatus(error.message, "error");
      }
    });

    rows.addEventListener("click", (event) => {
      const button = event.target.closest(`[data-edit-${prefix}]`);
      const item = button && items.find((entry) => String(entry.id) === button.getAttribute(`data-edit-${prefix}`));
      if (item) fillForm(item);
    });
    document.querySelector(refreshId).addEventListener("click", refreshOrReport);
    document.querySelector(cancelId).addEventListener("click", resetForm);

    resetForm();
    refreshOrReport();
  }

  setupList({
    prefix: "category", route: "/api/inventory/categories", key: "categories", refreshId: "#refreshCategories", cancelId: "#cancelCategoryEdit",
    label: "หมวด", empty: "ยังไม่มีหมวดสินค้า", saved: "บันทึกหมวดสินค้าแล้ว",
  });
  setupList({
    prefix: "shop", route: "/api/inventory/shops", key: "shops", refreshId: "#refreshShops", cancelId: "#cancelShopEdit",
    label: "ร้าน", empty: "ยังไม่มีร้านค้า", saved: "บันทึกร้านค้าแล้ว",
  });
});
