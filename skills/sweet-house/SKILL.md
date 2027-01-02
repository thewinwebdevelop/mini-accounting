---
name: sweet-house
description: Use when the user says เปิดเมนู or เพิ่มสินค้า in the Sweet House project, asks for เมนู Sweet House, เมนูสวีทเฮาส์, เมนูสวีทเฮ้าท์, or Sweet House shortcuts, or invoice import, continuation, status, and product creation actions for the Sweet House system. Not for unrelated accounting apps or software development.
---

# Sweet House quick actions

This is a persistent chat entrypoint for the user's Sweet House system. Respond in Thai. Show choices promptly; showing a menu does not call APIs or create records.

## Entry and selection

When invoked without a specific action, with `เปิดเมนู` in a Sweet House project/chat, or with `เมนู Sweet House`, `เมนูสวีทเฮาส์`, `เมนูสวีทเฮ้าท์`, or `เมนูลัดสวีทเฮาส์` (case/spacing variants included), present the following seven actions using the rendering contract below:

1. **สร้างเอกสารจากใบกำกับภาษี** — แนบรูป/PDF ให้ช่วยอ่านและเตรียมตรวจข้อมูล
2. **ทำ workflow ที่ค้างต่อ** — เปิดรายการเดิมและทำต่อจากจุดที่ค้าง
3. **ตรวจสถานะเอกสาร / workflow** — ดูความคืบหน้าและขั้นตอนถัดไป
4. **เปิดระบบสวีทเฮาส์** — เปิดเว็บเพื่อล็อกอินหรือทำงานเอง
5. **เพิ่มสินค้า** — ส่งชื่อสินค้า ร้านค้า สี ต้นทุน และรูปสินค้าแม่ เพื่อสร้างสินค้าแม่กับ child SKU
6. **List product** — แสดงรายการสินค้าแม่และ child SKU ทั้งหมดจากระบบ
7. **เพิ่มตัวเลือกสินค้า** — เพิ่ม child SKU ตาม Parent SKU สี และต้นทุนที่ระบุ

The short command `เปิดเมนู` means this action menu when Sweet House is the current project or established chat context. Accept normal whitespace and polite endings (e.g. `เปิดเมนูหน่อย`). It does not require `$sweet-house`. The direct commands `เพิ่มสินค้า`, `List product`, and `เพิ่มตัวเลือกสินค้า` select their matching product actions; product data supplied with that command should be acted on directly without showing the menu first. If the user names another app/menu, follow that request instead; do not hijack unrelated projects' menus.

### Rendering contract

If the current tools include `request_user_input_async`, **call that tool once to render the menu**. A numbered text response alone is not completion in that case. This is the user's choice of next task, not a request for permission.

Use exactly this argument object:

```json
{"questions":[{"title":"เมนูสวีทเฮาส์ — ต้องการทำงานอะไรต่อ?","options":["สร้างเอกสารจากใบกำกับภาษี","ทำ workflow ที่ค้างต่อ","ตรวจสถานะเอกสาร / workflow","เปิดระบบสวีทเฮาส์","เพิ่มสินค้า","List product","เพิ่มตัวเลือกสินค้า"]}]}
```

An accepted request means the picker is pending. Keep the current turn active until the user selects an action, cancels, or gives a different instruction. Use an interruptible wait such as clock.sleep in intervals of up to 60 seconds; on timeout continue waiting. Do not send a final reply, reopen the picker, or choose the highlighted default while waiting. Route the submitted selection as the requested action. Files must be attached in chat and sign-in must happen on the website; the choice prompt only chooses the task.

If this tool is absent or explicitly fails, show the numbered text menu above and say that this chat cannot display the popup; the user may answer by number or task name. Do not claim a popup opened without an accepted tool result. Do not use Plan-only input tools outside Plan mode. Do not claim a skill installs permanent buttons into the app.

A number selects only the latest Sweet House action menu visible in this chat. A new chat has no remembered numeric selection: if given only `2` without a menu, display the menu first. If the user already supplies an action, invoice, URL, or document ID, act on that request without repeating the menu or discarding attachments. Do not treat workflow choice numbers from the app as action-menu numbers.

## Action routing

- **1 — Import:** Read the current project's `docs/invoice-cowork.md` if present. Otherwise read [invoice import reference](references/invoice-import.md), bundled for sessions outside the source checkout. For attached bill images/PDFs without a workflow already selected for that bill, read briefly, fetch the live active catalog and call `request_user_input_async` with numbered workflow names immediately, before asking about payer/payment/tax details. Follow the workflow-selection contract in the guide/reference; do not show the generic four-action menu in its place. Retain the chosen template for additional evidence on the same bill and do not ask again. Default handoff: produce and deliver one extraction `.json` file with `{fields,lines,warnings}` for the user to import on the website themselves, plus the chosen workflow name and import-page link. Include a single JSON code block if they want to copy the object. Explain that the current website selects a JSON file and original evidence separately; it does not paste JSON or auto-select a workflow from the file. Generating this file needs no logged-in browser/session. Do not open a login handoff or upload via API unless the user explicitly asks you to operate the website for them. If the live catalog is inaccessible, still deliver extraction JSON and let the user choose the workflow on the website; never invent catalog entries. If no invoice is attached, request the file. Fetch active workflows from the user's authenticated system before offering them; never invent the catalog. Do not auto-confirm on menu selection alone: automatic versus manual completion is a separate business choice for the specific invoice.
- **2 — Continue:** Use the given batch/transaction URL or ID. If absent, list accessible current workflows using the signed-in browser/API, or ask for a URL/ID if access is unavailable. Inspect current state, pinned mode and checkpoints before resuming an already-confirmed paused batch. Never create a second import/transaction as a retry. Honor an already-authorized request to resume; do not ask for the same approval again.
- **3 — Status:** Read the identified workflow/document, report its current status, next step and link. If no ID or session is available, ask only for the missing information. This action does not submit, approve, complete, receive stock or resume work.
- **4 — Open:** Provide [ระบบสวีทเฮาส์](https://sweet-house-znczpe4qoq-as.a.run.app/) and [หน้านำเข้าใบกำกับภาษี](https://sweet-house-znczpe4qoq-as.a.run.app/assistant-invoice-import). Open the user's requested page with an available browser tool when appropriate.
- **5 — Add product:** Accept one or multiple product entries. Each entry includes name, shop, colors, cost, and a parent product image. Use an authenticated browser session, open `/inventory?mode=create-product`, and map shop to parent SKU prefix: หมวย → `SH-KHAM-`, มิ้น → `SH-MINT-`, เมย์ → `SH-MOMAY-`. If an entry includes an explicit `sku` number, use that exact numeric suffix with the shop prefix, for example มิ้น and `711` becomes `SH-MINT-711`. Check for collisions and report them before writing. For entries without an explicit SKU number, start at 825 unless existing records under that prefix have a higher numeric suffix, then assign the next available number in sequence. Before creating a batch, list existing parent SKUs and reserve numbers for all entries, grouped by shop prefix. Match product entry 1 to attached image file 1, entry 2 to image file 2, and so on in the order supplied. If the number of product entries and image files differs, stop and ask for the missing mapping. Create each parent with its assigned code and name, then create one child Stock SKU per color as `<Parent SKU>-<color>` with the supplied cost as default unit cost. Set the **ร้านค้า** field of every child SKU: หมวย → `Khamika`, มิ้น → `Mint`, เมย์ → `Momay`; also accept those English names and any other shop in the list. Colors of one parent may belong to different shops. Never guess: if no shop was given, leave `ยังไม่ระบุร้าน` and say so. A new shop is added at `/inventory-settings` only when the user asks. Do not write the shop in the parent description. Upload each matched image to its parent from the product detail page. The form requires a product category; select a clear existing match or ask for the category. Reload and verify every parent, child, cost, shop, and image in the UI, then report each image-to-parent mapping and assigned SKUs. If session or image upload is unavailable, report what remains incomplete.

When the user selects **เพิ่มสินค้า** without providing product data, show these four copyable templates and ask them to fill one. For batch, attach images in the same order as the entries.

ร้านค้าที่เลือกได้: หมวย (Khamika), มิ้น (Mint), เมย์ (Momay) หรือร้านอื่นที่มีในระบบ
รูปแบบสี/ต้นทุน: `สี1_ต้นทุน1,สี2_ต้นทุน2` เช่น `แดง_80,ขาว_85`
ถ้าระบุ `sku` ให้กรอกเฉพาะเลข ระบบเติม prefix ตามร้านค้า

ปกติ — ทุนเท่ากันทุกสี:
```text
ชื่อ:
ร้านค้า:
สี:
ทุน:
```

ทุนแยกตามสี:
```text
ชื่อ:
ร้านค้า:
สี/ต้นทุน:
```

ระบุเลข SKU เอง:
```text
sku:
ชื่อ:
ร้านค้า:
สี:
ทุน:
```

Batch — หลายสินค้าในคำสั่งเดียว:
```text
1)
ชื่อ:
ร้านค้า:
สี:
ทุน:

2)
ชื่อ:
ร้านค้า:
สี/ต้นทุน:
```
- **6 — List products:** Use the authenticated Sweet House system in a browser session the user has signed into. Open the inventory stock list, retrieve the complete product and child SKU listing, and present all parent products with their child SKUs, colors, sizes, shops, and statuses. Include all results, not just the currently visible page or filtered subset. If the list is paginated, continue through every page. This is read-only. If access is unavailable, give the sign-in link and explain that the full list remains unverified.
- **7 — Add product options:** Use the authenticated Sweet House system. Accept full Parent SKU (for example `SH-MINT-807`) or a number such as `807`. For a number, resolve the exact existing parent by numeric suffix. If missing or ambiguous, ask for the full SKU. Accept one shared cost for all colors or per-color `สี/ต้นทุน` entries such as `แดง_80,ขาว_85`. Create one child per color with SKU `<exact Parent SKU>-<color>`, assign its cost and its shop when given (same names as action 5; otherwise leave `ยังไม่ระบุร้าน`), inspect existing children to avoid duplicates, then reload the product detail and verify saved children, costs, and shops.

## Session and scope

Preparing/delivering extraction JSON requires no website session. Only when the user requests direct website/API operation, use a browser/session that the user has actually logged into via LINE. An installed skill does not grant API access or transfer login between browsers/chats. If access is missing, provide the sign-in link and explain what remains; never request passwords, cookies, LINE tokens or the server's signing secret in chat. Do not forge sessions, bypass auth or use production documents as test data.

For repository work, read applicable `AGENTS.md` and `agent.md`; read current source and production records rather than treating this skill as proof of a deployment. Do not run deployments, change templates, or perform other unrelated work merely because the menu was opened.

This skill supplies a selectable capability and an on-demand choice menu, with text fallback only when the popup tool is unavailable or fails. Do not claim it adds permanent LINE-style buttons or automatically sends a greeting into an empty new chat.
