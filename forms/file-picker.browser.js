// A file input replaces its files on every pick. These helpers add to them instead,
// show how many are chosen and let the user delete one at a time.
(function exposeFilePicker(root) {
  "use strict";

  const sameFile = (a, b) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

  function mergeFiles(current, added) {
    const merged = [...current];
    for (const file of added) {
      if (file.size > 0 && !merged.some((known) => sameFile(known, file))) merged.push(file);
    }
    return merged;
  }

  function sizeLabel(bytes) {
    return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  // Keeps every chosen file in `input.files`, so the page reads and uploads them as before.
  function enhance(input) {
    const document = input.ownerDocument;
    const nativeValue = Object.getOwnPropertyDescriptor(root.HTMLInputElement.prototype, "value");
    const list = document.createElement("div");
    list.className = "picked-files";
    list.dataset.pickedFilesFor = input.name;
    (input.closest("label") || input).after(list);
    let kept = [];

    function apply(files) {
      const transfer = new root.DataTransfer();
      for (const file of files) transfer.items.add(file);
      input.files = transfer.files;
      kept = [...files];
      render();
    }

    function render() {
      list.replaceChildren();
      list.hidden = !kept.length;
      if (!kept.length) return;
      const count = document.createElement("strong");
      count.textContent = `เลือกแล้ว ${kept.length} ไฟล์`;
      const items = document.createElement("ul");
      for (const file of kept) {
        const item = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = `${file.name} · ${sizeLabel(file.size)}`;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "ลบ";
        remove.setAttribute("aria-label", `ลบไฟล์ ${file.name}`);
        remove.addEventListener("click", () => {
          if (input.disabled) return;
          apply(kept.filter((other) => other !== file));
          input.dispatchEvent(new root.Event("change", { bubbles: true }));
        });
        item.append(name, remove);
        items.append(item);
      }
      list.append(count, items);
    }

    input.addEventListener("change", () => apply(mergeFiles(kept, input.files)));
    // Pages clear the input with `input.value = ""` after saving; that also empties the list.
    Object.defineProperty(input, "value", {
      configurable: true,
      get() { return nativeValue.get.call(this); },
      set(value) { nativeValue.set.call(this, value); if (!value) { kept = []; render(); } },
    });
    input.form?.addEventListener("reset", () => { kept = []; render(); });
    render();
  }

  const STYLE = `
    .picked-files { margin-top: 6px; padding: 8px 10px; border: 1px solid #d5dde6; border-radius: 6px; font-size: 12px; line-height: 1.5; }
    .picked-files[hidden] { display: none; }
    .picked-files ul { list-style: none; margin: 4px 0 0; padding: 0; }
    .picked-files li { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
    .picked-files span { overflow-wrap: anywhere; min-width: 0; }
    .picked-files button { flex: none; min-height: 32px; padding: 2px 10px; border: 1px solid #fecaca; border-radius: 6px; background: #fff; color: #991b1b; cursor: pointer; }`;

  function start() {
    const inputs = root.document.querySelectorAll("label.file-card input[type=file][multiple]");
    if (!inputs.length) return;
    const style = root.document.createElement("style");
    style.textContent = STYLE;
    root.document.head.append(style);
    inputs.forEach(enhance);
  }

  root.FilePicker = { mergeFiles, enhance };
  if (root.DataTransfer && root.document?.querySelectorAll) start();
})(typeof window === "undefined" ? globalThis : window);
