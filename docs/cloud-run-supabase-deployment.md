# Deploy to Google Cloud Run + Supabase

โปรเจกต์นี้รองรับการรัน backend เป็น stateless container บน Cloud Run โดยใช้
Supabase เป็นฐานข้อมูลและ private Storage หลัก ส่วนไฟล์ชั่วคราวระหว่างสร้าง
เอกสารจะอยู่ใน `/tmp` ของแต่ละ instance เท่านั้น

Cloud Run จะหยุดตั้งแต่ startup หากตรวจพบการตั้งค่า persistence แบบ `local`,
`shadow`, `dual-write` หรือ `DATA_BACKEND_FALLBACK=local` เพื่อป้องกันข้อมูล
หายเมื่อ instance ถูก recycle; ให้ใช้ `supabase-read` และ `LINE_INTAKE_BACKEND=supabase`
ตามตัวอย่างด้านล่าง

Cloud Run ต้องให้แอป listen ที่ `0.0.0.0` และ port ที่อยู่ในตัวแปร `PORT`;
โค้ดจะเปิดโหมดนี้อัตโนมัติเมื่อมี `K_SERVICE` หรือ `CLOUD_RUN=1` ตาม runtime
contract ของ Cloud Run: <https://cloud.google.com/run/docs/container-contract>

## 1. เตรียม Supabase

รัน migration ตามลำดับใน `supabase/migrations/` ผ่าน Supabase SQL Editor หรือ
Supabase CLI โดยเฉพาะตาราง `documents`, `document_files`,
`line_intake_items`, `storage_migration_records` และ bucket private
`sweet-house-files` รวมถึง `202610180001_shopee_custom_label_mappings.sql`
สำหรับ mapping SKU ของ Shopee Custom Label ก่อนเปิดใช้ฟีเจอร์นี้บน Cloud Run.

ชุดแก้ Supabase runtime ต้องรัน migration `202611100001` ถึง `202611100004`
และ `202611160001_commerce_idempotency_guards.sql` ก่อน deploy โค้ดใหม่:
เพิ่มคลังสินค้า/การจองสต็อก, commerce jobs,
การจองเลขเอกสาร และข้อมูลเชื่อมต่อ Google Drive ตามลำดับ
ทดสอบชุด migration ในฐานแยกก่อน และตรวจข้อมูลรหัสสินค้า/SKU ซ้ำก่อนสร้าง unique indexes.

จากนั้น migrate ข้อมูลเดิมจากเครื่องบริษัทตามคู่มือ
`docs/supabase-migration-runbook.md` ก่อนเปิดใช้ production read mode

## 2. เตรียม Google Cloud

เปิดใช้งาน Cloud Run, Artifact Registry และ Secret Manager แล้วสร้าง secret
อย่างน้อย:

- `sweet-house-supabase-secret` — Supabase server secret/service key
- `sweet-house-session-secret` — random session signing secret
- `sweet-house-line-channel-secret` — LINE Messaging API channel secret
- `sweet-house-line-access-token` — LINE Messaging API channel access token

Supabase secret/service key ใช้เฉพาะ backend เท่านั้น ห้ามใส่ใน frontend หรือ
ส่งไปใน LINE Mini App; Supabase เองจัดประเภท key นี้สำหรับ server-side code:
<https://supabase.com/docs/guides/getting-started/api-keys>

## 3. อัปเดต production

หลัง merge ให้ใช้ worktree ของ commit ล่าสุดใน origin/v.2.0.0 แล้วรัน
`./scripts/release-production.sh` เมื่อได้รับอนุญาต deploy เท่านั้น
สคริปต์จะตรวจ HEAD และสาขาบนเซิร์ฟเวอร์ สร้าง image จาก git archive
และปัก startup probe ตาม commit ก่อนทดสอบรุ่นที่ยังไม่รับ traffic
หากสาขาหรือรุ่นที่รับ traffic เปลี่ยนระหว่างทางให้ตรวจใหม่ก่อนรันอีกครั้ง
หากตรวจหลังสลับไม่ผ่าน สคริปต์จะย้อน traffic เฉพาะเมื่อรุ่นที่เพิ่งปล่อยยังรับ 100%

ห้าม deploy production จากไดเรกทอรีในเครื่องหรือใช้ latest เป็นเป้าของ traffic
การเปลี่ยน probe หรือใช้ YAML ทับทั้งบริการอาจทำให้การป้องกันรุ่นเก่าหายไป
รักษาค่า GOOGLE_EXPENSE_FOLDER_YYYY และการเชื่อม Secret Manager เดิม
ใช้ /api/healthz ดูรุ่นที่รับ request และ /api/healthz/release/<commit> ตรวจ build ที่อนุมัติ

## 4. ตั้งค่า LINE

- Webhook URL: `$SERVICE_URL/api/webhooks/line`
- Mini App Endpoint URL: `$SERVICE_URL` (หน้า root ของระบบ)
- ลิงก์ตรวจสอบไฟล์จาก webhook: `$SERVICE_URL/line-intake?intakeId=...`
- ใส่ `LINE_CHANNEL_SECRET` และ `LINE_CHANNEL_ACCESS_TOKEN` เป็น Cloud Run
  secret/env vars ตาม channel ที่ใช้กับ Messaging API
- ทดสอบ login ผ่าน LINE และส่งรูป/PDF เข้า webhook หลัง `/healthz` ผ่าน

## 5. ตรวจสอบ image ก่อน deploy

```bash
docker build -t sweet-house:cloud-run .
docker run --rm -p 8080:8080 \
  -e CLOUD_RUN=1 \
  -e SUPABASE_URL="https://YOUR_PROJECT.supabase.co" \
  -e SUPABASE_SERVICE_ROLE_KEY="SERVER_ONLY_SECRET" \
  -e SWEET_HOUSE_SESSION_SECRET="LOCAL_TEST_SECRET" \
  -e SWEET_HOUSE_AUTH_MODE=line \
  sweet-house:cloud-run
curl -fsS http://localhost:8080/api/healthz
```

ห้ามใช้ service key จริงใน shell history หรือ image test; ให้ใช้ Secret Manager
เมื่อ deploy จริง
