"use strict";
function shops(vendors,members,accounts){
  return vendors.map(v=>{
    const member=members.find(m=>m.vendor_id===v.id);
    return {...v,shopId:member?.shop_id || v.id,shopName:member?.shop_name || v.name,
      accounts:accounts.filter(a=>a.vendor_id===v.id).map(a=>({bank:a.bank,number:a.account_no,holder:a.holder}))};
  });
}
module.exports={shops};
