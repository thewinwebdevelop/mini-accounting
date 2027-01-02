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

The endpoint checks the active account and limits operations to expense_templates, expense_import, expense_add_evidence, expense_status, expense_download_packet, expense_create_draft and expense_prepare_step, plus the opt-in approval tools below. It does not expose a general API, payments or stock updates. The only files it returns are the PDFs of documents in the same expense workflow and that workflow's combined PDF. Only original attachments beneath a .codex-attachments directory are accepted by the live client. See docs/invoice-cowork.md for manual and automatic mode boundaries. Run node --test mcp/expenses.test.mjs after npm ci --prefix mcp.

### Step-by-step workflow and approval (approval is off by default)

The Thai guide for the accounting team is in docs/invoice-cowork.md, section "ลูปอนุมัติทีละขั้นผ่าน MCP".

| Tool | Switch | What it does |
| --- | --- | --- |
| expense_templates | none | Active templates with description, ordered document names and the inputs to collect. Show them to the owner, who chooses. Active templates this MCP cannot run (stock, unsupported) are named in `webOnlyTemplates` |
| expense_status | none | Steps, current step and `nextAction`. Use it to resume after an interrupted chat |
| expense_download_packet | none | Saves the combined PDF of a completed workflow locally: `99_ชุดรวมเอกสาร_workflow-transaction.pdf`, the file behind the packet button on the web page |
| expense_add_evidence | WRITE | Adds files that arrived after the import, or replaces the category and steps of a file already sent |
| expense_prepare_step | WRITE | Fills the current step, submits it for approval and saves its PDF locally |
| expense_review_document | APPROVE | Reads the current version again and saves its PDF |
| expense_approve_step | APPROVE | Approves and completes one step, then prepares the next one or completes the workflow. A next step without files is left for expense_add_evidence or expense_prepare_step |
| expense_revise_step | APPROVE | Records the refusal, edits the same document and renders a new PDF |
| expense_complete_workflow | APPROVE | Completes the workflow if the last approval could not |
| expense_sync_sheet, expense_sync_drive | APPROVE | One Google destination each, only with `confirmSync=true` |

WRITE is `SWEET_HOUSE_MCP_WRITE=1` on the client. APPROVE needs both switches:

- Backend: `EXPENSE_MCP_APPROVE=1`. Without it the approval actions return 404. The release script does not set it, and an update that only uses `--update-env-vars` keeps it.
- Client: `SWEET_HOUSE_MCP_APPROVE=1` registers the tools.

Rules the backend enforces:

- expense_import takes `evidenceTypes`, one category per path in the same order, required with more than one file. The web form and the audit packet of the expense request use the same category. On a substitute receipt, `vendorPaymentSlip` becomes its payment slip and the rest its other evidence. The review page starts with the first full tax invoice as the main invoice, else the first receipt, else none; none does not block the draft. An invoice that is already imported keeps its categories; repeating it with different ones is refused. Release the server before this client: an older server ignores the categories, and its result has no `evidence` list.
- expense_import takes `evidenceSteps`, required for every file: one list of step numbers per path, for example `[[2],[2],[3]]`. A step's document, its PDF and the web form of that step get only the files of that step. A step may have none, except a substitute receipt, which is refused before a document number is taken. The result shows file, step and heading in `evidenceByStep` and `evidence[].steps`. Files without an assignment (LINE, web import, batches from before this rule) stay on every step.
- expense_add_evidence works until the workflow is completed, on steps that have no document yet. A file is recognised by its content, so sending it again replaces its category and steps; it stays on steps whose document exists. Evidence of an existing document is changed on the web, and `evidenceByStep` does not follow those edits; `document.evidence` lists what the document really holds.
- Release the server before a client with `evidenceSteps`: an older server ignores them and puts every file on every step, and its result has no `evidenceByStep`. Start a new chat after updating the client so that it reads the new tools.
- expense_import needs the `templateId` of an active expense template. There is no default. The system has no permission per template; any active account that may create documents sees the same list.
- The current role of the EXPENSE_MCP_OWNER account must allow the action on the web (owner, admin or accounting).
- `reviewToken` covers the stored document and the exact bytes of its PDFs. Any change returns 409 and stores nothing. A document without a rendered form PDF cannot be approved.
- Repeating a successful call changes nothing. If the approval was stored but the next step failed, the response has `approved` and `continueError`.
- The status history records `via: "mcp"`, the account id and the reviewToken. approvedBy ends with "(ผ่าน AI/MCP)".
- When the owner has named approvers in /company-settings for a document kind, EXPENSE_MCP_OWNER must be one of them on that date. Otherwise the review has `canApprove: false` with the reason in `approvalBlocked`, and the approval returns 403. The name and position printed on the document are stored in `approverSnapshot` at approval and never change afterwards; approvedBy stays the account name.
- expense_download_packet takes only `batchId` and returns `transactionNo`, `completedAt`, `fileName`, `sha256`, `size` and `path`. It reads the stored file and renders, approves and syncs nothing. A workflow that is open or cancelled, a file that is missing or incomplete (409), a batch not imported by this account (404) and a file over 23 MiB (413) are refused with the reason. To create a missing file, use the refresh button on the web page. Release the server before this client: an older server answers "คำสั่งไม่ถูกต้อง".
- Completing through MCP never syncs Google, even when the template has syncGoogleDrive on. The web still follows that setting. The exception is a monthly set, below.
- A packet that lacks a file or has one that does not open carries `packetProblem` and `problemFiles`, here and in the status. Its first page says so too. The packet of a monthly set has no summary page and starts with the first document; a page in the place of each missing file says that the set is not complete.
- Only manual-mode expense batches imported by the same account are covered. Stock documents, cancellation, evidence of existing documents and payment stay on the web.

The backend cannot prove that a person confirmed, so keep expense_approve_step and both sync tools on manual approval in the client.

The MCP never draws a PDF. It downloads the files the web page opens, rendered by scripts/generate_*.py when the step is submitted. Approving renders them again with the same pages. For correct Thai marks the backend's Python needs uharfbuzz, as in the Dockerfile. Set SWEET_HOUSE_PYTHON to such an environment when running the backend locally.

### Sets of many bills (off by default)

One expense request that covers many bills. SETS needs `EXPENSE_SETS=1` on the backend, and `SWEET_HOUSE_MCP_SETS=1` with `SWEET_HOUSE_MCP_WRITE=1` on the client. The backend switch also offers the "complete documents" template (expense request, then payment voucher) in expense_templates. Release the backend first. The whole order, with backup and rollback, is in `docs/expense-sets-release-runbook.md`. Apply `supabase/migrations/202701010003_user_payment_accounts.sql` before it: until the table exists no set can be submitted, while other documents are submitted with a warning.

| Tool | Switch | What it does |
| --- | --- | --- |
| expense_set_create, expense_set_update | SETS | Starts a set or corrects its heading. The same heading returns the same set |
| expense_set_save_bill | SETS | Adds or corrects one bill and appends its files, at most 20 files and 20 MiB per call and 200 files per set. Files that were not stored are named in `missingFiles` |
| expense_set_remove, expense_set_move | SETS | Removes a bill or files, or moves bills with their files to another set |
| expense_set_arrange | SETS | Before submission: the order of the bills, the order of the files in a bill, and the one document that shows a file. Without it the evidence goes bill by bill (receipt, slip, photos) after the substitute receipt, or after the request in a set that has none. Every PDF, the checklist, the approver's page and the Drive names follow it. Attachment numbers follow the order |
| expense_set_status | SETS | Bills, attachment numbers, category totals, `submitErrors` and `warnings`. A bill without a file is a submit error. With `paths` it compares every original with what is stored |
| expense_set_round | SETS | Reads every monthly set of one accounting month, with its bills, problems and what was unpaid at month end, in one call |
| expense_set_create_draft | SETS | Creates the transaction and the draft request. expense_prepare_step then prepares and submits every document before the voucher, and returns their PDFs with one `approval` |
| expense_set_duplicate | SETS + APPROVE | Records the owner's decision that a bill is not a repeat |
| expense_set_approve | SETS + APPROVE | Approves every document before the voucher at once, recorded on each one. Needs `setReviewToken` and `netPayment` from the prepared PDFs |
| expense_set_pull_back | SETS + APPROVE | Takes a set that was not transferred back to drafts with a reason. Earlier versions are kept |
| expense_set_close | SETS + APPROVE | Closes the voucher with the transfer slip, without a second approval when everything matches |
| expense_set_discard_slip | SETS + APPROVE | Releases a slip that the owner decided does not belong to the set. Also releases the slip of a set whose workflow was cancelled: until then it counts as used. The reason, date and person stay in `slipHistory` |

- Once a monthly set is closed, here or on the web, the server records it in the Google Drive folder and Sheet of its accounting month without asking. `record` is `{recorded, problems}`. A missing or unreadable file stops both. A failure never reopens the set: `nextAction` stays `retry_record`, and expense_complete_workflow or the same expense_set_close tries the missing part again without doubling rows or files. Nothing else is recorded by itself.
- On Drive the `raw` folder of a monthly set has one folder for every bill from January 2027 on, named `บิล 02 - <date> - <shop> - <amount>` and numbered as in the request. A file of several bills is stored once in `หลักฐานใช้ร่วมหลายบิล`, the refund slip in `สลิปโอนคืนผู้เบิก`. The evidence pages in the PDFs are headed with the same name. After the upload the server reads the folders back: a file that is missing, in the folder of another bill or there twice is a problem in `record`. When somebody moved a file in Drive, remove the wrong copy before trying again.
- From accounting month 2027-01 every recorded item also gets one row per bill in the tab `<month> รายบิล`. Count the month's expenses from that tab only; the summary tab repeats the same money. When the bills do not add up to the request, nothing is written.
- expense_set_round reads a whole month at once. `complete=false` means `total` is null and `missing` names what could not be read. `unpaidAtMonthEnd` counts sets of that month or earlier without a transfer by its last day, whenever it is read. `total` includes drafts. `totalsByStatus` splits it by status; only the `waiting_transfer` amount is approved and ready to transfer.
- Tools with SETS alone only prepare, submit and edit drafts. A client without APPROVE has no tool that approves, completes, revises or syncs.
- Bills change only while the request is a draft. After that every change returns 409 and stores nothing. The web shows such a request read-only, with approval as usual.
- A set is submitted only when the company page names a reviewer and a payer and the requester has filled in a bank account on the profile page. `submitErrors` names what is missing. Other documents only return `warnings`.
- Each set has a `refId` such as EXP20270101, unique and at most 12 letters and digits. expense_set_status accepts it as `batchId`. It is printed on every document of the set and stays the same after a pull-back.
- `document.requesterAccount.accountNo` is the full number the owner transfers to. PDFs and copies sent to Google Drive hold the last 4 digits. Never log it.
- Approval is all or nothing. If one document changed after it was prepared, or saving fails half way, no document is approved. Printing the reviewer's or approver's name and date is not a change.
- Closing compares the payee, amount and Ref ID on the slip with the approved request and uses the date on the slip. With `closed: false` nothing was closed: show `mismatches` to the owner. The owner can accept a payee spelling, a Ref ID or a date, with a reason. Another amount, a shop as payee, unapproved documents and a used slip are always refused.
- The MCP and the server do not read the slip. The client types what is printed on it. A slip closes one set only, recognised by the same file or the same bank reference. A new photo of a used slip is caught only when its bank reference was typed correctly both times.
- The server writes the header date of the later documents of a set. A certificate has the date of its last submit, the voucher the transfer date of its slip and nothing before that. expense_revise_step refuses `documentDate` for them. The number, accounting month, Sheet tab and Drive folder stay in the month of the bills.
- Repeated or simultaneous closing closes once. The voucher records who closed it. The web cannot close the voucher of a set.
- On the server, `EXPENSE_MCP_DOCS_HASH` is the SHA-256 of a separate key for the document team. That key can prepare and edit drafts; the server answers 403 to approve, reject, revise, pull back, close and Google sync, whatever switches the client has. It must differ from the key behind `EXPENSE_MCP_HASH`.
- Apply migration `202701020001_compare_and_swap_documents.sql` before EXPENSE_SETS is enabled. Without it, approving, pulling back and closing a set fail and change nothing.
- Certificates and the voucher of a set repeat the request: its amount, bills, purpose and requester, who is the payee. A different amount or payee is refused.
- expense_import compares the bill with web documents and other imports. A possible repeat returns `existing: true` with `duplicates` and stores nothing until `duplicateDecision` is sent, which needs APPROVE.
- PDFs larger than one answer are downloaded in parts. Release the backend before a client that asks for parts; an older backend still answers small files whole.

PDFs are saved to `~/.sweet-house-expenses/pdf` (folder 700, files 600), or to the absolute path in `SWEET_HOUSE_EXPENSE_PDF_DIR`. They contain accounting data and are deleted by the MCP once they are more than 24 hours old: at start and every 15 minutes while it runs. If the MCP is not running, they are deleted the next time it starts. Only files in this folder whose name and content match what the MCP saved are removed; other files, subfolders and symlinks are left alone. The folder itself must not be a symlink. Deleting a copy does not affect the document or its pending approval: review it again to download a new copy. Copies made elsewhere, such as chat attachments, are not covered.

### OpenBot (stdio)

Use an absolute Node 24 command, the absolute path to expenses.mjs and
`--production` as two separate arguments. Register only the expense server.
In Marketplace → Apps restrict access to the accounting team before configuring
`SWEET_HOUSE_EXPENSE_KEY_FILE` as an absolute path to the existing private
credential file outside the repository (mode 600). Do not paste its contents.
The positional file argument takes precedence for existing Codex setups.

Tool discovery does not contact the backend. Without a configured file, calls
return a setup error. Start read-only with expense_templates and expense_status.
Only when authorized, set SWEET_HOUSE_MCP_WRITE=1 for the import, evidence, draft and prepare tools.
The original attachment restrictions still apply. Test with synthetic documents
using `node --test mcp/expenses.test.mjs` from the repository root.
