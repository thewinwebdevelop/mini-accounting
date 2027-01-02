// Names the reviewer and the payer and fills in the bank account, as the owner does on the web.
export const ACCOUNT={bankName:"ธนาคารตัวอย่าง",accountNo:"000-0-00123-4",accountName:"Owner"};
export const REVIEWER={name:"ผู้ตรวจ ตัวอย่าง",position:"นักบัญชี"};
export const PAYER={name:"ผู้จ่าย ตัวอย่าง",position:"การเงิน"};

export async function saveSigningSettings({base,userId="fixture",account=ACCOUNT}) {
  const login=await fetch(base+"/api/auth/mock-session",{method:"POST",headers:{origin:base}});
  const headers={cookie:login.headers.get("set-cookie").split(";")[0],origin:base,"content-type":"application/json"};
  const call=async(path,body)=>{
    const r=await fetch(base+path,{headers,...(body && {method:"POST",body:JSON.stringify(body)})});
    const data=await r.json();
    if (!r.ok) throw new Error(`${path} ${data.error}`);
    return data;
  };
  let {revision}=await call("/api/document-approvers");
  for (const [role,person,documentKinds] of [["reviewer",REVIEWER,["expense_request"]],["payer",PAYER,["payment_voucher"]]])
    ({revision}=await call("/api/document-approvers",{revision,role,signer:{...person,userId,documentKinds,startDate:"2026-01-01"}}));
  const {revision:version}=await call("/api/auth/payment-account");
  await call("/api/auth/payment-account",{revision:version,account});
  return {headers,call};
}
