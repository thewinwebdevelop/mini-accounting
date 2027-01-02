# ขั้นตอนเปิดใช้ชุดเอกสารรายจ่ายรายเดือน

สำรองข้อมูล → merge → migration → deploy แบบปิดสวิตช์ → ตรวจ → ตั้งค่า → เปิดสวิตช์ → ซิงก์รายการ ม.ค. ซ้ำ

**ยังไม่ได้ทำขั้นใดกับระบบจริง** ทุกขั้นที่มี 🔒 ต้องได้รับอนุมัติจากเจ้าของก่อน การ Confirm Spec และการรับ PR ไม่ใช่การอนุมัติ deploy

ไม่ต้องใช้รหัสผ่านฐานข้อมูล คำสั่งใช้ Supabase CLI ที่ล็อกอินบัญชีของร้านไว้แล้วในเครื่องนี้ การสำรองลองกับฐานข้อมูลจริงแล้ว (อ่านอย่างเดียว) ส่วน migration และการกู้คืนลองกับสำเนาในเครื่อง ผลอยู่ท้ายเอกสาร คำสั่ง `gcloud` ที่เปลี่ยนระบบยังไม่ได้ลอง

## สิ่งที่ต้องได้จากเจ้าของก่อนเริ่ม

| เรื่อง | รายละเอียด |
| --- | --- |
| อนุมัติ PDF ตัวอย่าง | ชุดรวมหลังปิดชุด 3 แบบ แบบละ 2-3 บิล และโครงโฟลเดอร์ Drive ของชุดเดียวกัน |
| อนุมัติขั้นที่มี 🔒 | ขั้น 1 ถึง 7 ให้อนุมัติแยกได้ทีละขั้น |
| ช่วงเวลา | หยุดใช้เว็บและ MCP และไม่ส่งบิลเข้า LINE ตั้งแต่เริ่มสำรองจนตรวจหลัง deploy เสร็จ |
| ที่เก็บไฟล์สำรอง | ดิสก์ที่เข้ารหัส เข้าถึงได้เฉพาะผู้ดูแล ไฟล์มีข้อมูลการเงิน ห้ามเข้า Git หรือส่งในแชท |

### สิ่งที่เจ้าของต้องทำเอง

| ทำเมื่อ | เรื่อง |
| --- | --- |
| ก่อนขั้น 1 | ให้ผู้ใช้หยุดใช้เว็บและ MCP และหยุดส่งบิลเข้า LINE |
| ขั้น 5 | กรอกผู้ตรวจ ผู้จ่ายเงิน และบัญชีรับเงินของผู้เบิกบนเว็บ และเปิดแม่แบบ "เอกสารครบ" |
| ขั้น 6 | ตรวจ PDF ร่างของชุดแรกก่อนส่งอนุมัติ แล้วอนุมัติ โอนเงิน และแนบสลิปเอง |
| หลังชุดแรก | เปิด Drive และ Sheet ดูว่าโฟลเดอร์บิลและแถวรายบิลถูกต้อง |

เครื่องใช้ขนาดเดิม 512 MiB, 1 vCPU ตามที่เจ้าของตัดสิน ห้ามเพิ่มหน่วยความจำ CPU หรือจำนวนเครื่องขั้นต่ำในขั้นใด

ฐานข้อมูลจริงไม่มี backup อัตโนมัติและไม่มี PITR ไฟล์จากขั้น 1 จึงเป็นทางกู้คืนเดียว

## 1. 🔒 สำรองข้อมูล

รัน `supabase db dump` ทีละคำสั่ง **ห้ามรันพร้อมกัน** เพราะแต่ละครั้งออกรหัสชั่วคราวใหม่ คำสั่งอื่นจะต่อไม่ได้ ห้ามใช้ `--debug` หรือแสดงผล `--dry-run`

```bash
set -euo pipefail; umask 077
REF=rltufgxdlcfnykvqbqwg; HIST=supabase_migrations
B=~/SweetHouseBackups/$(date +%Y-%m-%d-%H%M)-before-expense-sets && mkdir "$B" && mkdir "$B/db"
q() { supabase db query --remote=$REF --read-only --output-format json "$@" | python3 -c 'import json,sys
for r in json.load(sys.stdin)["rows"]: print(*r.values(), sep="|")'; }

supabase db dump --remote=$REF -f "$B/db/schema.sql"                                         # โครงสร้าง public
supabase db dump --remote=$REF --data-only --use-copy -s public,auth,storage -f "$B/db/data.sql"
supabase db dump --remote=$REF --data-only --use-copy -s $HIST -f "$B/db/history.sql"        # ประวัติ migration
supabase db dump --remote=$REF --role-only -f "$B/db/roles.sql"
supabase db dump --remote=$REF -s public,auth,storage -f "$B/db/schema-all.sql"              # เก็บไว้เทียบ ไม่ใช้กู้คืน
supabase storage cp -r -j 4 --experimental --remote=$REF ss:///sweet-house-files "$B/storage"
gcloud run services describe sweet-house --project mini-accounting-509820 \
  --region asia-southeast1 --format=json > "$B/cloud-run.json"
```

ตรวจก่อนไปต่อ ทุกข้อต้องผ่าน

```bash
grep -c '^COPY ' "$B/db/data.sql"                                              # ลองเมื่อ 2 ม.ค. 2570 ได้ 70 ตาราง
find "$B/storage" -type f | wc -l
find "$B/storage" -type f -exec stat -f %z {} + | awk '{s+=$1} END {print s}'   # Linux: stat -c %s
q "select count(*) a, sum((metadata->>'size')::bigint) b from storage.objects where bucket_id='sweet-house-files'"
Q="select (select md5(string_agg(t::text,'|' order by source_key)) from documents t) a,
  (select md5(string_agg(t::text,'|' order by t::text)) from document_files t) b,
  (select md5(string_agg(t.data::text,'|' order by t.id)) from line_workflow_state t) c"
q "$Q" > "$B/before.txt"
```

- `line_workflow_state` เทียบเฉพาะช่อง `data` เพราะระบบเพิ่มเลข `version` เองตลอดเวลาแม้ไม่มีคนใช้
- จำนวนไฟล์และไบต์ในเครื่องตรงกับฐานข้อมูล
- ลองกู้คืนลง Supabase ในเครื่อง ตามหัวข้อ "กู้คืนข้อมูล" แล้วค่า `$Q` ตรงกับ `before.txt`
- จดชื่อ revision ที่รับ traffic อยู่จาก `cloud-run.json` เรียกว่า `OLD`

## 2. 🔒 Merge

1. Merge #39 (ชุดของเดือนก่อน ม.ค. 2570) เข้า branch ของ #38 (`feat/expense-sets-cash-steps`)
2. Merge #38 (ชุดเงินสด 3 ขั้นและคอลัมน์ "ไฟล์แนบ" ในใบเบิก) เข้า branch ของ #37 (`feat/expense-sets-phase5`)
3. Merge เข้า `v.2.0.0` ตามลำดับ #33 → #34 → #35 → #36 → #37

ใช้ merge commit ไม่ใช้ squash เพราะ PR ต่อกัน รอ CI ผ่านทุกครั้ง ก่อน deploy ตรวจว่า `git log origin/v.2.0.0` มี commit ของ #38 และ #39

## 3. 🔒 Migration

มี 2 ไฟล์ (#38 และ #39 ไม่เพิ่ม migration) เพิ่มตารางและฟังก์ชันใหม่เท่านั้น ไม่แก้ข้อมูลเดิม โปรแกรมเดิมทำงานต่อได้

1. `202701010003_user_payment_accounts.sql`
2. `202701020001_compare_and_swap_documents.sql`

```bash
q "select string_agg(version, ' ' order by version) v from supabase_migrations.schema_migrations"
q "select to_regclass('public.line_workflow_state') a, to_regclass('public.partner_loans') b, to_regclass('public.consignment_periods') c"
```

ประวัติ migration ของระบบจริงขาด 5 ไฟล์ (ตรวจแบบอ่านอย่างเดียว 2 ม.ค. 2570): 2 ไฟล์ข้างบน และ 3 ไฟล์ที่มีผลในฐานข้อมูลครบแล้วแต่ไม่ได้จดไว้ คือ `202611190001`, `202612260001`, `202612300001` ตารางทั้งสามต้องมีอยู่ **ถ้าขาดไฟล์อื่นนอกจากนี้ หรือตารางใดไม่มี ให้หยุด**

ห้ามใช้ `supabase migration up`, `--include-all` หรือ `db push` เพราะจะรัน 3 ไฟล์เก่าซ้ำ คำสั่งนี้รวม 2 ไฟล์และการจดประวัติเป็นคำสั่ง SQL เดียว (`do`) จึงสำเร็จทั้งหมดหรือไม่มีอะไรเปลี่ยนเลย

```bash
M=supabase/migrations
{ echo "do \$run\$ begin perform set_config('lock_timeout','5s',true); execute \$m1\$"
  cat $M/202701010003_user_payment_accounts.sql
  echo "\$m1\$; execute \$m2\$"
  cat $M/202701020001_compare_and_swap_documents.sql
  echo "\$m2\$; insert into supabase_migrations.schema_migrations(version,name) values
  ('202701010003','user_payment_accounts'),('202701020001','compare_and_swap_documents'); end \$run\$;"
} > "$B/migrate.sql"
supabase db query --remote=$REF --yes -f "$B/migrate.sql"      # คำสั่งเดียวในขั้นนี้ที่เขียนฐานข้อมูลจริง
q "$Q" | diff - "$B/before.txt" && echo "ข้อมูลเดิมไม่เปลี่ยน"
q "select to_regclass('public.user_payment_accounts') a, to_regprocedure('public.compare_and_swap_documents(jsonb)') b,
  has_table_privilege('authenticated','public.user_payment_accounts','select') c, has_function_privilege('anon','public.compare_and_swap_documents(jsonb)','execute') d"
```

ถ้าคำสั่งตอบผิดพลาดหรือหลุดกลางทาง ให้ดูประวัติและชื่อตารางด้วย `q` ก่อน ห้ามรันซ้ำทันที

ผลที่ถูกต้อง: มีชื่อตารางและฟังก์ชัน ตามด้วย `False|False`

## 4. 🔒 Deploy แบบปิดสวิตช์

ห้ามตั้ง `EXPENSE_SETS` ในขั้นนี้ ใช้ checkout ที่ตรงกับ `origin/v.2.0.0`

```bash
./scripts/release-production.sh
```

สคริปต์ตรวจรุ่นใหม่ก่อนย้าย traffic และย้อนเองถ้าตรวจไม่ผ่าน

สิ่งที่เปลี่ยนทันทีแม้สวิตช์ปิด

- ใบเบิกใหม่ทุกใบไม่มีช่องผู้จ่ายเงิน ช่องนี้อยู่ในใบสำคัญจ่าย
- ระบบเตือนบิลที่อาจเคยเบิกแล้ว
- รายการเดือนบัญชี ม.ค. 2570 เป็นต้นไปลงแท็บ `<เดือน> รายบิล` เพิ่มเมื่อซิงก์

ตรวจโดยไม่แก้รายการจริง

- ดูรายการเดิมที่เป็นร่าง รออนุมัติ และปิดแล้วอย่างละ 1 รายการ รวม TXN-2026-09-0006 ผ่าน `expense_status` ก่อนและหลัง deploy ข้อมูลต้องเหมือนเดิม และค่า `$Q` กับจำนวนไฟล์ใน Supabase ต้องไม่เปลี่ยน
- ผู้ดูแลไม่มีบัญชีเข้าเว็บ เจ้าของจึงเปิดรายการเดียวกันและ PDF บนเว็บตอนทำขั้น 5 ก่อนเปิดสวิตช์ เปิดดูอย่างเดียว
- `expense_templates` และ `expense_status` ผ่าน MCP ตอบได้ และยังไม่แสดงแม่แบบเอกสารครบ
- ไม่มี error ใหม่ใน log

## 5. ตั้งค่าก่อนเปิด

เจ้าของหรือผู้มีสิทธิ์ทำบนเว็บ

- หน้าข้อมูลบริษัท: ผู้ตรวจเอกสารบัญชี และผู้จ่ายเงิน
- หน้าข้อมูลส่วนตัวของผู้ขอเบิก: บัญชีรับเงิน
- หน้าแม่แบบ: มีแม่แบบ "เอกสารครบ" (ใบเบิก → ใบสำคัญจ่าย) ที่เปิดใช้อยู่ ถ้าไม่มีให้สร้าง

ถ้าให้ทีมเอกสารใช้กุญแจแยก ผู้ดูแลสร้างกุญแจเองและใช้เฉพาะค่า SHA-256 บนเซิร์ฟเวอร์ ห้ามซ้ำกับกุญแจเดิม

## 6. 🔒 เปิดสวิตช์

```bash
run=(gcloud run services) ; at=(--project mini-accounting-509820 --region asia-southeast1)
"${run[@]}" update sweet-house "${at[@]}" --no-traffic --tag=sets-check \
  --update-env-vars=EXPENSE_SETS=1                # เพิ่ม ,EXPENSE_MCP_DOCS_HASH=<sha256> ถ้าใช้กุญแจทีมเอกสาร
"${run[@]}" describe sweet-house "${at[@]}" --format='value(status.latestCreatedRevisionName)'   # เรียกว่า SETS
```

- จด revision ที่รับ traffic ก่อนสลับ เรียกว่า `OFF` (โปรแกรมเดียวกันแต่ปิดสวิตช์)
- เปิด URL ของแท็ก `sets-check` ที่ `/api/healthz` ต้องตอบ `ok`
- ขนาดเครื่องต้องเท่าเดิม: `"${run[@]}" describe sweet-house "${at[@]}" --format='value(spec.template.spec.containers[0].resources.limits)'` ต้องเป็น `cpu=1` และ `memory=512Mi`
- ย้าย traffic: `"${run[@]}" update-traffic sweet-house "${at[@]}" --to-revisions=SETS=100`
- เครื่องที่ใช้ MCP: อัปเดตไฟล์ `mcp/` เป็นรุ่นเดียวกัน ตั้ง `SWEET_HOUSE_MCP_SETS=1` และ `SWEET_HOUSE_MCP_WRITE=1` แล้วเริ่ม MCP ใหม่ ทำหลังเซิร์ฟเวอร์เสมอ เครื่องทีมเอกสารไม่ตั้ง `SWEET_HOUSE_MCP_APPROVE`
- `expense_templates` ต้องแสดง `setDocumentSteps` ของแม่แบบเงินสด 3 ขั้น: ใบเบิก → ใบรับรองแทนใบเสร็จ → ใบสำคัญจ่าย ไม่ต้องแก้แม่แบบบนเว็บ บิลเดี่ยวและงานที่เริ่มแล้วยังใช้ขั้นเดิมที่มีใบรับรองการจ่ายเงินสดส่วนตัว
- ชุดแรกใช้บิลย้อนหลังจริง 2-3 บิลที่ทีมบัญชีเตรียม และหยุดที่ PDF ร่างให้เจ้าของตรวจก่อนส่งอนุมัติ
- หลังปิดชุดแรก เปิดโฟลเดอร์ `raw` ใน Drive: บิลละ 1 โฟลเดอร์ ชื่อตรงกับหัวกระดาษหน้าหลักฐานใน PDF และ `record.problems` ต้องว่าง
- PDF ชุดรวมหนึ่งไฟล์เก็บใน Supabase ได้ไม่เกิน 50 MB (เพดานเดิมของ bucket) ระบบจึงหยุดก่อนส่งขออนุมัติเมื่อหลักฐานใน PDF รวมเกิน 48 MB รูปละประมาณ 4 MB หลังย่อแล้วได้ราว 50 บิลหรือ 150 รูป ให้นำบางบิลออกด้วย `expense_set_remove` แล้วใส่ในอีกชุด

### เฝ้าดูหน่วยความจำ

**ยังไม่ได้วัดชุด 30 บิลซ้ำหลังเพิ่มหัวกระดาษ 2 บรรทัดและโฟลเดอร์แยกบิล** ตัวเลข 322, 323 และ 339 MiB (สูงสุด 66% ของ 512 MiB) เป็นของโค้ดก่อนเปลี่ยน และวัดใน Docker ไม่ใช่ Cloud Run จริง จึงต้องเพิ่มขนาดชุดทีละขั้น

1. เริ่มจากชุด 2-3 บิล แล้วประมาณ 10 บิล แล้วจึง 30 บิล ทำทีละชุด
2. หลังเตรียมเอกสาร หลังอนุมัติ และหลังปิดชุดทุกครั้ง ดูกราฟ Cloud Run → `sweet-house` → Metrics → Memory utilization แล้วรอประมาณ 5 นาทีให้กราฟมาครบ
3. ค้น log ว่าหน่วยความจำเต็มหรือไม่ ผลที่ถูกต้องคือไม่มีบรรทัดใด

```bash
gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="sweet-house" AND textPayload:"Memory limit"' \
  --project mini-accounting-509820 --freshness=1h --format='value(timestamp,resource.labels.revision_name,textPayload)'
```

| พบ | ทำอะไร |
| --- | --- |
| ไม่เกิน 65% | เพิ่มขนาดชุดขั้นต่อไปได้ |
| เกิน 65% ถึง 80% | ไม่ทำชุดที่ใหญ่กว่านี้ แจ้งเจ้าของพร้อมตัวเลข |
| เกิน 80% หรือมี `Memory limit` หรือเครื่องเริ่มใหม่เอง | ย้าย traffic กลับ `OFF` ทันทีตามหัวข้อ "ย้อนกลับ" แล้วแจ้งเจ้าของ ห้ามเพิ่มหน่วยความจำเอง |

ถ้าเครื่องหยุดกลางงาน ต้นฉบับใน Supabase และ Drive ยังอยู่ ให้ดูสถานะชุดด้วย `expense_set_status` ก่อนทำขั้นเดิมซ้ำ

## 7. 🔒 ซิงก์รายการ ม.ค. 2570 ซ้ำ

รายการเดือน ม.ค. ที่ซิงก์ก่อน deploy มีเฉพาะแถวสรุป จึงยังไม่อยู่ในยอดของแท็บรายบิล ให้ซิงก์ Sheet ของรายการเหล่านั้นอีก 1 ครั้ง ระบบเพิ่มแถวรายบิลโดยไม่เพิ่มแถวสรุปหรือไฟล์ซ้ำ จากนั้นเทียบยอดแท็บรายบิลกับแถวสรุป เดือน ธ.ค. 2569 และก่อนหน้าไม่ต้องทำ

## ชุดของเดือนก่อน ม.ค. 2570

- ยอดของเดือนนับจากแถวสรุปที่เดียว ชุดใหม่ลงแถวสรุป 1 แถว และลงแท็บ `<เดือน> รายบิล` เพื่อดูรายละเอียด ช่องยอดรวมในแท็บรายบิลดึงจากแท็บสรุป ห้ามบวกสองแท็บรวมกัน
- รายการเดิมของเดือนเก่าไม่ถูกแก้และไม่ต้องซิงก์ซ้ำ บิลเดี่ยวของเดือนเก่าลงเฉพาะแถวสรุปตามเดิม
- Drive ของชุดแยกโฟลเดอร์ตามบิลเหมือนชุด ม.ค. 2570 อยู่ในโฟลเดอร์ของเดือนบัญชีเดิม
- ชุดที่โอนคืนไปแล้ว **ห้ามโอนอีก** เทียบยอดสลิปกับยอดชุดก่อนขออนุมัติ แล้วปิดด้วยสลิปเดิมพร้อม `batchId` เจ้าของยืนยันชุดละ 1 ครั้งเมื่อสลิปไม่มี Ref ID หรือวันที่โอนอยู่ก่อนวันอนุมัติ ยอดไม่ตรงปิดไม่ได้

## ย้อนกลับ

เลือกวิธีที่เบาที่สุดที่แก้ปัญหาได้

| อาการ | ทำอะไร | ผลต่อข้อมูล |
| --- | --- | --- |
| ปัญหาเฉพาะชุดรายเดือน | ย้าย traffic ไป `OFF` | ไม่มี งานเดิมใช้ได้ครบ ชุดที่ค้างยังอยู่ |
| งานเดิมมีปัญหา | ย้าย traffic ไป `OLD` | ไม่มี แต่ต้องหยุดทำชุดรายเดือนทุกชุด |
| ข้อมูลเสียหาย | หยุดใช้ระบบ แล้วกู้คืนจากไฟล์สำรอง | รายการหลังเวลาสำรองหาย ต้องให้เจ้าของอนุมัติแยก |

```bash
"${run[@]}" update-traffic sweet-house "${at[@]}" --to-revisions=<OFF หรือ OLD>=100
```

- **เมื่อใช้ `OLD` ห้ามเตรียม อนุมัติ หรือปิดชุดรายเดือน** โปรแกรมเดิมเปิดดูชุดได้ แต่ไม่ตรวจสลิปและไม่อนุมัติพร้อมกันทั้งชุด
- ไม่ต้องย้อน migration โปรแกรมเดิมไม่ใช้ตารางและฟังก์ชันใหม่ การลบตารางทำให้บัญชีรับเงินที่กรอกไว้หาย
- **ห้ามซิงก์ Drive ของชุดรายเดือนด้วย `OLD`** โปรแกรมเดิมไม่รู้จักโฟลเดอร์แยกบิล จะวางไฟล์ซ้ำใน `raw` โดยตรง
- การซิงก์ด้วย `OLD` ลงเฉพาะแถวสรุป หลังกลับมาใช้รุ่นใหม่ให้ทำขั้น 7 อีกครั้ง
- การย้าย traffic ไม่ลบแถวหรือไฟล์ที่ลง Google แล้ว

### กู้คืนข้อมูล

ลองกับ Supabase ในเครื่องก่อนเสมอ ใช้กับระบบจริงได้เมื่อเจ้าของอนุมัติเฉพาะครั้ง และต้องสำรองสภาพปัจจุบันอีกชุดก่อน

```bash
mkdir /tmp/sh-restore && cd /tmp/sh-restore && supabase init && supabase db start      # Supabase ว่างในเครื่อง ไม่มี migration
TARGET=postgresql://supabase_admin:postgres@127.0.0.1:54322/postgres
psql "$TARGET" -q -v ON_ERROR_STOP=1 -1 -f "$B/db/schema.sql" -f "$B/db/data.sql" > /dev/null
psql "$TARGET" -qc "revoke execute on all functions in schema public from public, anon, authenticated"
psql "$TARGET" -Atc "$Q" | diff - "$B/before.txt" && echo "ตรงกับไฟล์สำรอง"
```

- ต้องใช้ผู้ใช้ `supabase_admin` และฐานที่ว่าง Supabase ในเครื่องเปิดสิทธิ์ฟังก์ชันให้ผู้ใช้ทั่วไปเอง จึงต้องถอนสิทธิ์ตามบรรทัดที่ 4
- **การกู้คืนทับระบบจริงยังไม่ได้ลองโดยไม่ใช้รหัส** ถ้าจำเป็นต้องทำ ให้ขอเจ้าของอนุมัติและวางรหัสผ่านฐานข้อมูลผ่าน `~/SweetHouseBackups/วางรหัสฐานข้อมูล.command` การขึ้นระบบตามปกติและการย้ายกลับรุ่นเดิมไม่ต้องใช้
- ไฟล์เอกสารเก็บด้วยชื่อที่มีรหัสเนื้อหา รุ่นใหม่ไม่เขียนทับรุ่นเก่า ปกติจึงคืนเฉพาะฐานข้อมูล ถ้าไฟล์หายให้คัดลอกกลับ `supabase storage cp -r -j 4 --experimental "$B/storage/documents" ss:///sweet-house-files/documents` และทำซ้ำกับ `line-intakes`
- ตรวจไฟล์ที่หาย: `select count(*) from document_files f left join storage.objects o on o.name=f.object_path where o.name is null` ต้องได้ 0

## ผลลองแบบไม่ใช้รหัสกับข้อมูลจริง (2 ม.ค. 2570)

อ่านฐานข้อมูลจริงอย่างเดียว ส่วนที่เขียนทำกับสำเนาในเครื่อง ระบบจริงยังเปิดใช้อยู่ระหว่างลอง

| ขั้น | ผล |
| --- | --- |
| สำรองฐานข้อมูล | public 37 ตาราง auth 26 storage 7 ไม่มีข้อมูลในไฟล์ 4 ตาราง: ตารางภายในของ Supabase 2 (`auth.schema_migrations`, `storage.migrations`) และตารางว่าง 2 |
| สำรองไฟล์แนบ | 1,170 ไฟล์ 329,705,421 ไบต์ ใช้ 4 นาที 9 วินาที |
| กู้คืนลงฐานว่าง | ตรงกัน 72 จาก 74 ตาราง รวม 3,819 แถว ที่ต่างคือเลข `version` ของ `line_workflow_state` ซึ่งระบบเพิ่มเอง และ `storage.migrations` ซึ่ง Supabase ในเครื่องสร้างเอง |
| Migration บนสำเนา ใช้ประวัติจริง 17 รายการ | สำเร็จ ประวัติเป็น 19 แถวเดิมไม่เปลี่ยน สิทธิ์ผู้ใช้ทั่วไปเป็นเท็จทั้งสองช่อง |
| ทำให้ผิดหลังไฟล์แรก และหลังจดประวัติ | ย้อนทั้งหมดทั้งสองกรณี รันซ้ำหลังสำเร็จไม่มีอะไรเปลี่ยน |

## ผลซ้อมกับ Supabase ในเครื่อง (2 ม.ค. 2570 ข้อมูลจำลอง)

| ขั้น | ผล |
| --- | --- |
| สำรอง | 159 ไฟล์ 2,030,128 ไบต์ ตรงกับฐานข้อมูล |
| Migration 2 ไฟล์ (วิธี `psql` เดิม) | แถวเอกสาร ไฟล์ และสถานะงานเดิมไม่เปลี่ยน สิทธิ์ผู้ใช้ทั่วไปเป็น `f|f` |
| รันเฉพาะ 2 ไฟล์เมื่อประวัติขาด 5 ไฟล์ | สำเร็จ รันซ้ำแล้วไม่มีอะไรเปลี่ยน ส่วน `migration up` ไม่ยอมรัน |
| โปรแกรมใหม่ทำงานเก่าต่อ | ร่าง รออนุมัติ และอนุมัติบางใบ ปิดได้ PDF ที่อนุมัติแล้ว 14 ไฟล์ไม่เปลี่ยน |
| ย้อนไปโปรแกรมเดิมหลัง migration | งานที่เหลือปิดได้ PDF ที่อนุมัติแล้ว 27 ไฟล์ไม่เปลี่ยน |
| กู้คืนลงฐานว่าง | แถวตรงกับไฟล์สำรอง ไฟล์ครบ 159 และทำงานต่อจนปิดได้ |
| โปรแกรมเดิมกับชุดรายเดือน | เปิดดูชุดร่าง รออนุมัติ อนุมัติแล้ว และปิดแล้วได้ (ทดสอบแบบเก็บไฟล์ในเครื่อง) |
