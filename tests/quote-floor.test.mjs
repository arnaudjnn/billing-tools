// The deployment's lowest price per credit (`config.quotes.minUnitPriceMinor`), held where a
// negotiated price is TYPED: `quote_plan_change` (via quotePlanRequest) and `sell_credits`.
// A pricing policy that lives only in a document is one an operator can mistype past.

process.env.STRIPE_SECRET_KEY ??= "sk_test_fake";

import assert from "node:assert/strict";
import { test } from "vitest";

import { runWithAuth } from "../dist/auth.js";
import { quotePlanRequest, requestPlanChange, listPlanRequests } from "../dist/plan-request.js";
import { registerQuoteTools } from "../dist/tools/quotes.js";
import { resolveConfig } from "../dist/types.js";
import { fakeAdapter } from "./helpers.mjs";

const BASE = { baseUrl: "https://x.test", currency: "eur", tax: { mode: "none" } };

test("no floor unless a deployment declares one", () => {
  assert.deepEqual(resolveConfig(BASE).quotes, { minUnitPriceMinor: 0 });
  assert.deepEqual(resolveConfig({ ...BASE, quotes: { minUnitPriceMinor: 0.5 } }).quotes, { minUnitPriceMinor: 0.5 });
});

async function withAsk() {
  const adapter = fakeAdapter();
  const plans = {
    free: { sells: { kind: "nothing" }, sale: "free" },
    enterprise: { sells: { kind: "seats", intervals: ["yearly"], seatTypes: { u: { price: { monthly: 1800, yearly: 21600 } } } }, cap: { kind: "wallet" }, sale: "quote" },
  };
  const ask = await requestPlanChange(adapter, "org_1", { memberId: "user_1", plans, currentPlan: "free", plan: "enterprise" });
  const id = ask.request?.id ?? (await listPlanRequests(adapter, "org_1"))[0].id;
  return { adapter, id };
}

test("quotePlanRequest refuses a price under the floor and stores nothing", async () => {
  const { adapter, id } = await withAsk();
  const res = await quotePlanRequest(adapter, "org_1", { requestId: id, credits: 1_000_000, unitPriceMinor: 0.4, minUnitPriceMinor: 0.5 });
  assert.deepEqual(res, { ok: false, reason: "below_floor" });
  assert.equal((await listPlanRequests(adapter, "org_1")).find((r) => r.id === id).status, "pending");
});

test("a price AT the floor is quoted", async () => {
  const { adapter, id } = await withAsk();
  const res = await quotePlanRequest(adapter, "org_1", { requestId: id, credits: 1_000_000, unitPriceMinor: 0.5, minUnitPriceMinor: 0.5 });
  assert.equal(res.ok, true);
  assert.equal(res.request.quote.totalMinor, 500_000);
});

function tools(config) {
  const handlers = {};
  const server = { tool: (name, _d, _s, fn) => (handlers[name] = fn) };
  registerQuoteTools(server, fakeAdapter(), { config: resolveConfig(config) });
  return handlers;
}

test("sell_credits refuses an amount that works out under the floor, before touching Stripe", async () => {
  process.env.BILLING_OPERATOR_TOKEN = "optok_floor";
  const { sell_credits } = tools({ ...BASE, quotes: { minUnitPriceMinor: 0.5 } });
  // 1 000 000 credits for 4 000 € is 0.4 cents a credit.
  const out = await runWithAuth(null, () => sell_credits({ workspace_id: "org_1", credits: 1_000_000, amount: 4_000 }), {
    operatorToken: "optok_floor",
  });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /floor of 0\.5 minor units per credit/);
  delete process.env.BILLING_OPERATOR_TOKEN;
});
