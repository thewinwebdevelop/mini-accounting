import { test } from "../fixtures/playwright.fixture.mjs";
import { checkStockCostPaymentVoucher } from "../pages/stock-cost-payment-voucher.flow.mjs";

test("stock cost voucher requires signed payment evidence before completion", async ({ ownerPage }) => {
  await checkStockCostPaymentVoucher(ownerPage);
});
