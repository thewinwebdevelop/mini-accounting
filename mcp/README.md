# Sweet House MCP

ใช้ Node 24 และ `npm ci --prefix mcp` จากรากโปรเจกต์ เครื่องมือสื่อสารผ่าน stdio

## ฐานทดสอบในเครื่อง

```sh
codex mcp add sweet-house-local --env SWEET_HOUSE_MCP_WRITE=1 -- "$(command -v node)" "$PWD/mcp/local.mjs" "$PWD/tmp/mcp-local"
```

เปิด backend บน 127.0.0.1 พอร์ตสุ่มเมื่อเริ่ม MCP และปิดเมื่อจบ ข้อมูลคงอยู่ใน tmp/mcp-local ของ worktree นี้ ใช้เฉพาะข้อมูลจำลอง เพราะ backend ในโหมดนี้ไม่มีการล็อกอิน และโปรแกรมอื่นในเครื่องเข้าถึงพอร์ตได้ อย่าชี้ไปที่โฟลเดอร์ข้อมูลจริงหรือใช้หลายตัวเขียนพร้อมกัน หากย้าย worktree ให้ลงทะเบียนใหม่

## เชื่อม backend ที่มีอยู่

ใช้ `node mcp/server.mjs` แทน local.mjs กำหนด environment ใน MCP client

- SWEET_HOUSE_API_ORIGIN ระบุ HTTPS origin ของร้าน ค่าเริ่มต้น http://127.0.0.1:8787
- SWEET_HOUSE_SESSION_FILE ระบุ absolute path ของไฟล์นอก repo สิทธิ์ 600 ที่มีเฉพาะค่า sweet_house_session ที่ออกโดยระบบสำหรับบัญชีที่ได้รับอนุญาต อ่านใหม่ทุกครั้ง ต้องเปลี่ยนเมื่อหมดอายุ ห้ามใส่ค่าลงแชตหรือ Git
- SWEET_HOUSE_MCP_WRITE เปิดด้วย 1 เท่านั้น ค่าเริ่มต้นอ่านอย่างเดียว ใช้สิทธิ์ตาม backend ตรวจ healthz และ auth/me ก่อนใช้งานจริง

## ตัวอย่าง arguments

- sweet_house_read ใช้ `{"route":"inventory/stock-list"}`
- sweet_house_read ใช้ `{"route":"vendors","segments":["matches"],"query":{"name":"ร้านทดสอบ"}}`
- sweet_house_write ใช้ `{"method":"POST","route":"vendors","body":{"name":"ร้านทดสอบ","address":"เชียงใหม่"}}` เฉพาะฐานทดสอบ

ดูรายการ route ใน tools/list ส่ง segments แยกทีละส่วนตาม API ของ local-server.mjs รองรับ JSON request และผลลัพธ์ข้อความหรือไฟล์แบบ base64 ไม่รองรับ multipart, OAuth callback, webhook หรือ internal worker ขึ้นกับรุ่น backend และสิทธิ์บัญชี ต้องขออนุมัติก่อนยืนยันเอกสาร ลงสต็อก หรือส่งข้อมูลภายนอก หากหมดเวลาให้ตรวจสถานะก่อนส่งซ้ำ

ทดสอบด้วย Node 24 หลังติดตั้ง dependencies ที่รากและใน mcp และมี Google Chrome แล้ว

```sh
node --test mcp/e2e.test.mjs tests/vendor-e2e.test.mjs tests/authorization.logic.test.mjs
```

## Expense assistant
Use Node 24 with expenses.mjs --production /absolute/path/to/private-key-file. Set SWEET_HOUSE_MCP_WRITE=1 only to enable invoice import and manual draft creation. The dedicated random 32-byte hex credential stays in a mode 600 file outside Git. For a release, set EXPENSE_MCP_HASH to the SHA-256 hex digest of the trimmed credential and EXPENSE_MCP_OWNER to the authorized app user UUID. Rotate the key by updating that digest. The release keeps existing settings when these variables are absent.

The endpoint checks the active account and limits operations to expense_templates, expense_import, expense_status and expense_create_draft, plus the opt-in approval tools below. It does not expose a general API, file downloads, payments or stock updates. Only original attachments beneath a .codex-attachments directory are accepted by the live client. See docs/invoice-cowork.md for manual and automatic mode boundaries. Run node --test mcp/expenses.test.mjs after npm ci --prefix mcp.

### Document approval (off by default)

Approval needs both switches; SWEET_HOUSE_MCP_WRITE does not enable it:

- Backend: `EXPENSE_MCP_APPROVE=1`. Without it `review` and `approve` return 404. The release script does not set it, and an update that only uses `--update-env-vars` keeps it.
- Client: `SWEET_HOUSE_MCP_APPROVE=1` registers the two tools.

`expense_review_document` reads one document of an assistant batch and returns its reviewToken. `expense_approve_document` approves that one document and requires the same reviewToken, documentNo and netPayment plus `confirmApproval=true`. The user must confirm every document. The backend cannot prove that a person confirmed, so keep the client tool on manual approval.

- The current role of the EXPENSE_MCP_OWNER account must allow approval on the web (owner, admin or accounting).
- If the document changed after the review, the call returns 409 and stores nothing. Repeating a successful call changes nothing.
- The status history records `via: "mcp"`, the account id and the reviewToken. approvedBy ends with "(ผ่าน AI/MCP)".
- Only manual-mode expense batches imported by the same account are covered. Stock documents, submission, rejection, completion and payment stay on the web.

### OpenBot (stdio)

Use an absolute Node 24 command, the absolute path to expenses.mjs and
`--production` as two separate arguments. Register only the expense server.
In Marketplace → Apps restrict access to the accounting team before configuring
`SWEET_HOUSE_EXPENSE_KEY_FILE` as an absolute path to the existing private
credential file outside the repository (mode 600). Do not paste its contents.
The positional file argument takes precedence for existing Codex setups.

Tool discovery does not contact the backend. Without a configured file, calls
return a setup error. Start read-only with expense_templates and expense_status.
Only when authorized, set SWEET_HOUSE_MCP_WRITE=1 for import and draft tools.
The original attachment restrictions still apply. Test with synthetic documents
using `node --test mcp/expenses.test.mjs` from the repository root.
