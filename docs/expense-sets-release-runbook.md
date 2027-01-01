# ขั้นตอนเปิดใช้ชุดเอกสารรายจ่ายรายเดือน

สำรองข้อมูล → merge → migration → deploy แบบปิดสวิตช์ → ตรวจ → ตั้งค่า → เปิดสวิตช์ → ซิงก์รายการ ม.ค. ซ้ำ

**ยังไม่ได้ทำขั้นใดกับระบบจริง** ทุกขั้นที่มี 🔒 ต้องได้รับอนุมัติจากเจ้าของก่อน การ Confirm Spec และการรับ PR ไม่ใช่การอนุมัติ deploy

คำสั่งสำรอง migration กู้คืน และการสลับโปรแกรมใหม่/เก่า ซ้อมแล้วกับ Supabase ในเครื่องด้วยข้อมูลจำลอง (ผลอยู่ท้ายเอกสาร) ส่วนคำสั่ง `gcloud` และการต่อฐานข้อมูลจริงยังไม่ได้ลอง

## สิ่งที่ต้องได้จากเจ้าของก่อนเริ่ม

| เรื่อง | รายละเอียด |
| --- | --- |
| อนุมัติ PDF ตัวอย่าง | 6 ไฟล์ (1 บิลและ 30 บิล ของ 3 ชุด) |
| ช่วงเวลา | หยุดใช้เว็บและ MCP ตั้งแต่เริ่มสำรองจนตรวจหลัง deploy เสร็จ |
| ที่เก็บไฟล์สำรอง | ดิสก์ที่เข้ารหัส เข้าถึงได้เฉพาะผู้ดูแล ไฟล์มีข้อมูลการเงิน ห้ามเข้า Git หรือส่งในแชท |
| สิทธิ์ฐานข้อมูล | `DB_URL` ของระบบจริง ผู้ดูแลใส่เองในเครื่อง ห้ามส่งในแชทหรือพิมพ์ลงประวัติคำสั่ง |

เครื่องใช้ขนาดเดิม 512 MiB, 1 vCPU ตามที่เจ้าของตัดสิน ห้ามเพิ่มหน่วยความจำ CPU หรือจำนวนเครื่องขั้นต่ำในขั้นใด

ฐานข้อมูลจริงไม่มี backup อัตโนมัติและไม่มี PITR ไฟล์จากขั้น 1 จึงเป็นทางกู้คืนเดียว

## 1. 🔒 สำรองข้อมูล

`pg_dump` ต้องเป็นรุ่นเท่ากับหรือใหม่กว่าฐานข้อมูล

```bash
umask 077
read -rs DB_URL && export DB_URL                 # วาง URL แล้วกด Enter
B=/path/to/encrypted-disk/sweet-house-$(date +%Y%m%d-%H%M) && mkdir "$B"

pg_dump "$DB_URL" -Fc --no-owner -n public -n auth -n storage -f "$B/database.dump"
supabase storage cp -r -j 4 --experimental --remote ss:///sweet-house-files "$B/storage"
gcloud run services describe sweet-house --project mini-accounting-509820 \
  --region asia-southeast1 --format=json > "$B/cloud-run.json"
```

ตรวจก่อนไปต่อ ทุกข้อต้องผ่าน

```bash
pg_restore -l "$B/database.dump" | grep -c "TABLE DATA"
find "$B/storage" -type f | wc -l
find "$B/storage" -type f -exec stat -f %z {} + | awk '{s+=$1} END {print s}'   # Linux: stat -c %s
psql "$DB_URL" -Atc "select count(*), sum((metadata->>'size')::bigint) from storage.objects where bucket_id='sweet-house-files'"
Q="select md5(string_agg(t::text,'|' order by source_key)) from documents t;
   select md5(string_agg(t::text,'|' order by t::text)) from document_files t;
   select md5(string_agg(t::text,'|' order by t::text)) from line_workflow_state t"
psql "$DB_URL" -Atc "$Q" > "$B/before.txt"
```

- จำนวนไฟล์และไบต์ในเครื่องตรงกับฐานข้อมูล
- ลองกู้คืน `database.dump` ลง Supabase ในเครื่อง ตามหัวข้อ "กู้คืนข้อมูล" แล้วค่า `$Q` ตรงกับ `before.txt`
- จดชื่อ revision ที่รับ traffic อยู่จาก `cloud-run.json` เรียกว่า `OLD`

## 2. 🔒 Merge

Merge เข้า `v.2.0.0` ตามลำดับ #33 → #34 → #35 → #36 → PR ของเฟส 5 แบบ merge commit ไม่ใช้ squash เพราะ PR ต่อกัน รอ CI ผ่านทุกครั้ง

## 3. 🔒 Migration

มี 2 ไฟล์ เพิ่มตารางและฟังก์ชันใหม่เท่านั้น ไม่แก้ข้อมูลเดิม โปรแกรมเดิมทำงานต่อได้

1. `202701010003_user_payment_accounts.sql`
2. `202701020001_compare_and_swap_documents.sql`

```bash
supabase migration list --remote="$DB_URL"
```

รายการที่ค้างต้องมีแค่ 2 ไฟล์นี้ **ถ้ามีไฟล์อื่นค้าง ให้หยุด** ห้ามใช้ `migration up` หรือ `db push` เพราะจะรันไฟล์เก่าซ้ำ

```bash
supabase migration up --remote="$DB_URL"
psql "$DB_URL" -Atc "$Q" | diff - "$B/before.txt" && echo "ข้อมูลเดิมไม่เปลี่ยน"
psql "$DB_URL" -Atc "select to_regclass('public.user_payment_accounts'), to_regprocedure('public.compare_and_swap_documents(jsonb)'),
  has_table_privilege('authenticated','public.user_payment_accounts','select'), has_function_privilege('anon','public.compare_and_swap_documents(jsonb)','execute')"
```

ผลที่ถูกต้อง: มีชื่อตารางและฟังก์ชัน ตามด้วย `f|f`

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

- เปิดรายการเดิมที่เป็นร่าง รออนุมัติ และปิดแล้วอย่างละ 1 รายการ รวม TXN-2026-09-0006 เปิดดูอย่างเดียว ข้อมูลและ PDF ต้องเหมือนเดิม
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
- ชุดแรกใช้บิลจริงจำนวนน้อย และหยุดที่ PDF ร่างให้เจ้าของตรวจก่อนส่งอนุมัติ
- หลังชุดแรก ดูกราฟ Memory utilization ของ Cloud Run และ log คำว่า `Memory limit` ก่อนทำชุดใหญ่ ผลวัดใน Docker นับไฟล์ใน `/tmp` แล้ว แต่ระบบไฟล์ของ Cloud Run จริงยังไม่ได้ลอง ถ้าใช้เกิน 80% หรือเครื่องเริ่มใหม่เอง ให้ย้าย traffic กลับ `OFF` แล้วแจ้งเจ้าของ ห้ามเพิ่มหน่วยความจำเอง
- PDF ชุดรวมหนึ่งไฟล์เก็บใน Supabase ได้ไม่เกิน 50 MB (เพดานเดิมของ bucket) ระบบจึงหยุดก่อนส่งขออนุมัติเมื่อหลักฐานใน PDF รวมเกิน 48 MB รูปละประมาณ 4 MB หลังย่อแล้วได้ราว 50 บิลหรือ 150 รูป ให้นำบางบิลออกด้วย `expense_set_remove` แล้วใส่ในอีกชุด

## 7. 🔒 ซิงก์รายการ ม.ค. 2570 ซ้ำ

รายการเดือน ม.ค. ที่ซิงก์ก่อน deploy มีเฉพาะแถวสรุป จึงยังไม่อยู่ในยอดของแท็บรายบิล ให้ซิงก์ Sheet ของรายการเหล่านั้นอีก 1 ครั้ง ระบบเพิ่มแถวรายบิลโดยไม่เพิ่มแถวสรุปหรือไฟล์ซ้ำ จากนั้นเทียบยอดแท็บรายบิลกับแถวสรุป เดือน ธ.ค. 2569 และก่อนหน้าไม่ต้องทำ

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
- การซิงก์ด้วย `OLD` ลงเฉพาะแถวสรุป หลังกลับมาใช้รุ่นใหม่ให้ทำขั้น 7 อีกครั้ง
- การย้าย traffic ไม่ลบแถวหรือไฟล์ที่ลง Google แล้ว

### กู้คืนข้อมูล

ลองกับ Supabase ในเครื่องก่อนเสมอ ใช้กับระบบจริงได้เมื่อเจ้าของอนุมัติเฉพาะครั้ง และต้องสำรองสภาพปัจจุบันอีกชุดก่อน

```bash
TARGET=postgresql://postgres:postgres@127.0.0.1:54322/postgres      # Supabase ในเครื่อง ที่รัน migration ถึงรุ่นเดียวกับไฟล์สำรอง
pg_restore --data-only --no-owner -n public -f "$B/data.sql" "$B/database.dump"
T=$(psql "$TARGET" -Atc "select string_agg(format('%I.%I',schemaname,tablename),',') from pg_tables where schemaname='public'")
psql "$TARGET" -v ON_ERROR_STOP=1 -1 -c "truncate $T cascade" \
  -c 'set session_replication_role = replica' -f "$B/data.sql"
psql "$TARGET" -Atc "$Q" | diff - "$B/before.txt" && echo "ตรงกับไฟล์สำรอง"
```

- ใช้ `psql` ตามนี้ การใช้ `pg_restore` ต่อฐานโดยตรงไม่ผ่าน เพราะผู้ใช้ `postgres` ตั้ง `session_replication_role` ตอนเชื่อมต่อไม่ได้
- ไฟล์เอกสารเก็บด้วยชื่อที่มีรหัสเนื้อหา รุ่นใหม่ไม่เขียนทับรุ่นเก่า ปกติจึงคืนเฉพาะฐานข้อมูล ถ้าไฟล์หายให้คัดลอกกลับ `supabase storage cp -r -j 4 --experimental "$B/storage/documents" ss:///sweet-house-files/documents` และทำซ้ำกับ `line-intakes`
- ตรวจไฟล์ที่หาย: `select count(*) from document_files f left join storage.objects o on o.name=f.object_path where o.name is null` ต้องได้ 0

## ผลซ้อมกับ Supabase ในเครื่อง (2 ม.ค. 2570 ข้อมูลจำลอง)

| ขั้น | ผล |
| --- | --- |
| สำรอง | 159 ไฟล์ 2,030,128 ไบต์ ตรงกับฐานข้อมูล |
| Migration 2 ไฟล์ | แถวเอกสาร ไฟล์ และสถานะงานเดิมไม่เปลี่ยน สิทธิ์ผู้ใช้ทั่วไปเป็น `f|f` |
| โปรแกรมใหม่ทำงานเก่าต่อ | ร่าง รออนุมัติ และอนุมัติบางใบ ปิดได้ PDF ที่อนุมัติแล้ว 14 ไฟล์ไม่เปลี่ยน |
| ย้อนไปโปรแกรมเดิมหลัง migration | งานที่เหลือปิดได้ PDF ที่อนุมัติแล้ว 27 ไฟล์ไม่เปลี่ยน |
| กู้คืนลงฐานว่าง | แถวตรงกับไฟล์สำรอง ไฟล์ครบ 159 และทำงานต่อจนปิดได้ |
| โปรแกรมเดิมกับชุดรายเดือน | เปิดดูชุดร่าง รออนุมัติ อนุมัติแล้ว และปิดแล้วได้ (ทดสอบแบบเก็บไฟล์ในเครื่อง) |
