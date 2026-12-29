# SKU Mapping บน Mac ของทีมบัญชี

หน้า [ตรวจชุด](http://127.0.0.1:8796/sku-mapping) ใช้ SQLite แยกที่ `<agent>/.mini-accounting/mapping.sqlite` เก็บข้อมูลแต่ละรุ่นของการแก้ไขใน versions โดยใช้ revision กันการเขียนทับ ทุกครั้งที่เปิดหน้าเดิมหลัง Agent แก้ ให้กดโหลดใหม่ ข้อมูลไม่ส่งไปยัง Supabase, inventory_bundle_components หรือระบบออเดอร์

ติดตั้งบน macOS หลังติดตั้งเครื่องมืออ่านข้อมูลของ Agent บัญชีแล้ว ใช้ Node 24, npm และ Python 3 จากราก repo
```sh
AGENT="$HOME/OpenBot/Agents/agent-6ce40dcc-9c10-4a5c-859e-18932986fa03"
/usr/bin/python3 mcp/mapping/install.py "$AGENT" "$HOME/.nvm/versions/node/v24.15.0/bin/node"
"$AGENT/scripts/sku-mapping" lookup 577-
```
ตัวติดตั้งวาง runtime ไว้ใน ~/Library/Application Support/SweetHouseAccounting/mapping-runtime และเปิด LaunchAgent local.sweethouse.sku-mapping เมื่อเข้าสู่ระบบ อัปเดตโดยติดตั้งซ้ำ ทะเบียนอ้างอิงเป็นภาพข้อมูล ณ วันที่ดึง มีราคา #577 ที่เจ้าของแจ้ง กรณี SKU ไม่มีในทะเบียนจะระบุว่ารอตรวจ ดึงทะเบียนใหม่โดยไม่เปลี่ยนชุดที่บันทึกไว้ได้ด้วย
```sh
/usr/bin/python3 mcp/mapping/catalog.py "$AGENT" "$AGENT/.mini-accounting"
```

อ่านวิธีใช้ใน agent-guide.md คำสั่งของ Agent เรียก MCP แบบ stdio ผ่าน SDK และเปิดเฉพาะ lookup กับ draft การตรวจรับใช้หน้าเว็บบน loopback เครื่องนี้ ไม่มี login เพิ่มเติม วิธีนี้แยกเครื่องมือของ Agent แต่ไม่แยกสิทธิ์ระดับ OS ของโปรแกรมที่ทำงานในบัญชี macOS เดียวกัน ห้ามนำพอร์ตนี้ไปเผยแพร่ภายนอก หลีกเลี่ยงการลบพื้นที่ Agent โดยไม่ได้สำรอง SQLite ไว้ก่อน
ทดสอบด้วย Node 24 และ Chrome เมื่อมี Playwright ที่ราก repo และติดตั้ง npm ci --prefix mcp แล้ว
```sh
node --test mcp/mapping/e2e.test.mjs
```

## SKU Alias
อ่านไฟล์ sales_info ที่ดาวน์โหลดจาก Seller Centre ร้านไทย 6817250 โดยตรง จากรากโครงการให้ระบุไฟล์จริงในตัวแปร EXPORT และใช้ Node 24
```sh
umask 077
mkdir -p tmp
python3 mcp/mapping/shopee-export.py "$EXPORT" tmp/variants.json
node mcp/mapping/import-alias.mjs "$AGENT/.mini-accounting" tmp/variants.json
```
เปิด http://127.0.0.1:8796/sku-alias เพื่อยืนยันหรือเลิกเชื่อมรหัส การนำเข้าแต่ละครั้งเก็บประวัติและสร้างข้อเสนอใหม่ ตรวจ ID ที่ยืนยันแล้วก่อนอ้างรหัสเดิม รุ่นและตัวเลือก ชื่ออย่างเดียวไม่ยืนยันคู่ ข้อมูล SKU เดิมว่างจะคงว่าง Parent ของร่างเก่าบางรายการเป็นเลขกลางที่ตั้งเมื่อทำรายงาน ไม่มีการเขียนกลับ Shopee หรือปรับสต็อก เครื่องมือ MCP mapping_alias เป็นแบบอ่านอย่างเดียว
