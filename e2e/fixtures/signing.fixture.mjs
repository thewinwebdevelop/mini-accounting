// What a monthly set needs before it can be sent: a reviewer, a payer and the owner's account.
export const ACCOUNT = { bankName: "ธนาคารตัวอย่าง", accountNo: "0000001234", accountName: "Owner" };
export const REVIEWER = { name: "ผู้ตรวจ ตัวอย่าง", position: "นักบัญชี", userId: "accounting-1" };
export const PAYER = { name: "ผู้จ่าย ตัวอย่าง", position: "การเงิน", userId: "owner-1" };

export async function configureSigning(ownerPage, baseUrl) {
  const call = async (path, data) => {
    const headers = { origin: new URL(baseUrl).origin };
    const response = data ? await ownerPage.request.post(path, { headers, data }) : await ownerPage.request.get(path);
    const body = await response.json();
    if (!response.ok()) throw new Error(`${path} ${body.error}`);
    return body;
  };
  // Tests of one worker share the app, so a person who is already there stays.
  for (const [role, person, documentKinds] of [["reviewer", REVIEWER, ["expense_request"]], ["payer", PAYER, ["payment_voucher"]]]) {
    const { revision, signers } = await call("/api/document-approvers");
    if (!signers.some((signer) => signer.role === role)) await call("/api/document-approvers", { revision, role, signer: { ...person, documentKinds, startDate: "2026-01-01" } });
  }
  const { revision, account } = await call("/api/auth/payment-account");
  if (!account) await call("/api/auth/payment-account", { revision, account: ACCOUNT });
}
