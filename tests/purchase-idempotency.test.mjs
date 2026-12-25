// One purchase is charged once, however many times it is asked for.
//
// `buy_credits` is called by agents, over a network, and an agent whose request timed out
// calls again. The Stripe key it charged under ended in `Date.now()`, so every retry was a
// new key and the card was charged twice — under a comment saying a retried call reuses the
// invoice. These run the retry itself against a Stripe that keeps state.

process.env.STRIPE_SECRET_KEY ??= "sk_test_fake";

import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import Stripe from "stripe";

import { __setStripeForTests, purchaseCredits, DUPLICATE_PURCHASE_WINDOW_MS } from "../dist/billing.js";

const config = { currency: "eur", baseUrl: "https://app.test", internalDomains: [] };
const START = Date.UTC(2026, 11, 25, 10, 5);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
  __setStripeForTests(undefined);
  vi.useRealTimers();
});
const later = (ms) => vi.setSystemTime(Date.now() + ms);
const MINUTE = 60_000;

/** Stripe as far as a purchase sees it: idempotency keys with their replay header, invoice
 *  states, and one charge per invoice. */
function stripeAccount() {
  const s = { invoices: new Map(), charges: [], wallet: 0, sent: [], card: "pm_1", decline: false };
  const keyed = new Map();
  let seq = 0;
  const once = (key, params, make) => {
    const hit = keyed.get(key);
    const json = JSON.stringify(params);
    if (hit) {
      if (hit.json !== json) throw new Stripe.errors.StripeIdempotencyError({ message: "same key, other parameters" });
      return { ...hit.result, lastResponse: { headers: { "idempotent-replayed": "true" } } };
    }
    const result = make();
    keyed.set(key, { json, result });
    return { ...result, lastResponse: { headers: {} } };
  };
  const client = {
    customers: {
      retrieve: async () => ({ email: "team@acme.test", balance: -s.wallet, currency: "eur", metadata: {} }),
      createBalanceTransaction: async (_c, p, o) =>
        once(o.idempotencyKey, p, () => ((s.wallet -= p.amount), { id: `cbt_${++seq}` })),
    },
    paymentMethods: { list: async () => ({ data: s.card ? [{ id: s.card }] : [] }) },
    invoiceItems: { create: async (p, o) => once(o.idempotencyKey, p, () => ({ id: `ii_${++seq}` })) },
    invoices: {
      list: ({ created }) => {
        const all = [...s.invoices.values()].filter((i) => i.created >= created.gte).reverse();
        return { data: all, async *[Symbol.asyncIterator]() { yield* all.map((i) => ({ ...i })); } };
      },
      retrieve: async (id) => ({ ...s.invoices.get(id) }),
      create: async (p, o) =>
        once(o.idempotencyKey, p, () => {
          const inv = { id: `in_${++seq}`, status: "draft", created: Math.floor(Date.now() / 1000), customer: "cus_1", currency: "eur", metadata: p.metadata };
          s.invoices.set(inv.id, inv);
          return { ...inv };
        }),
      finalizeInvoice: async (id) => {
        const inv = s.invoices.get(id);
        if (inv.status !== "draft") throw new Error("This invoice is already finalized");
        Object.assign(inv, { status: "open", hosted_invoice_url: `https://invoice.stripe.com/i/${id}` });
        return { ...inv };
      },
      pay: async (id, o) => {
        const inv = s.invoices.get(id);
        if (inv.status === "paid") throw new Error("Invoice is already paid");
        if (s.decline) throw new Error("Your card was declined.");
        inv.status = "paid";
        s.charges.push({ id, card: o.payment_method ?? "default" });
        return { ...inv };
      },
      sendInvoice: async (id) => (s.sent.push(id), { ...s.invoices.get(id) }),
    },
  };
  __setStripeForTests(client);
  return Object.assign(s, { client });
}

const buy = (opts = {}, amount = 20) =>
  purchaseCredits("cus_1", "org_1", amount, config, { method: "saved_card", tax: { taxRates: [] }, ...opts });

test("a blind retry does not charge the card again, and names the purchase that did", async () => {
  const s = stripeAccount();
  const first = await buy();
  later(45_000);
  const again = await buy();

  assert.equal(first.status, "charged");
  assert.equal(again.status, "refused");
  assert.equal(again.reason, "duplicate_purchase");
  assert.equal(again.invoiceId, first.invoiceId);
  assert.match(again.message, /idempotency_key/);
  assert.equal(s.charges.length, 1);
  assert.equal(s.wallet, 2_000);
});

test("…including across the edge of the ten-minute bucket its Stripe key is built from", async () => {
  const s = stripeAccount();
  vi.setSystemTime(Date.UTC(2026, 11, 25, 10, 9, 50));
  await buy();
  later(20_000);
  assert.equal((await buy()).reason, "duplicate_purchase");
  assert.equal(s.charges.length, 1);
});

test("the same key returns the first purchase", async () => {
  const s = stripeAccount();
  const first = await buy({ idempotencyKey: "k1" });
  later(3 * 60 * MINUTE);
  const again = await buy({ idempotencyKey: "k1" });

  assert.deepEqual(again, { ...first, replayed: true });
  assert.equal(s.charges.length, 1);
  assert.equal(s.wallet, 2_000, "granted once");
});

test("buying the same amount twice on purpose works: another key, another amount, or later", async () => {
  const s = stripeAccount();
  assert.equal((await buy()).status, "charged");
  assert.equal((await buy({ idempotencyKey: "second" })).status, "charged");
  assert.equal((await buy({ idempotencyKey: "third" })).status, "charged");
  assert.equal((await buy({}, 30)).status, "charged");
  later(DUPLICATE_PURCHASE_WINDOW_MS + MINUTE);
  assert.equal((await buy()).status, "charged");
  assert.equal(s.charges.length, 5);
});

for (const [name, opts] of [["with a key", { idempotencyKey: "k1" }], ["without one", {}]]) {
  test(`two calls at the same moment charge once, ${name}`, async () => {
    const s = stripeAccount();
    const out = await Promise.all([buy(opts), buy(opts)]);
    assert.equal(s.invoices.size, 1);
    assert.equal(s.charges.length, 1);
    assert.equal(s.wallet, 2_000);
    assert.equal(out.filter((o) => o.status === "charged" && !o.replayed).length, 1);
  });
}

test("after a decline, the retry pays the bill already open, with the card on file now", async () => {
  const s = stripeAccount();
  s.decline = true;
  assert.equal((await buy()).reason, "charge_failed");
  s.decline = false;
  s.card = "pm_2";
  later(MINUTE);
  const out = await buy();

  assert.equal(out.status, "charged");
  assert.equal(s.invoices.size, 1, "no second invoice left open behind it");
  assert.deepEqual(s.charges, [{ id: out.invoiceId, card: "pm_2" }]);
  assert.equal(s.wallet, 2_000);
});

test("a call that died between the charge and the grant is completed by its retry", async () => {
  const s = stripeAccount();
  const grant = s.client.customers.createBalanceTransaction;
  s.client.customers.createBalanceTransaction = async () => { throw new Error("socket hang up"); };
  await assert.rejects(buy({ idempotencyKey: "k1" }));
  s.client.customers.createBalanceTransaction = grant;

  assert.equal((await buy({ idempotencyKey: "k1" })).status, "charged");
  assert.equal(s.charges.length, 1);
  assert.equal(s.wallet, 2_000);
});

test("a payment another call completed is a success, not a decline", async () => {
  const s = stripeAccount();
  const pay = s.client.invoices.pay;
  s.client.invoices.pay = async (id, o) => { await pay(id, o); return pay(id, o); };
  assert.equal((await buy()).status, "charged");
  assert.equal(s.charges.length, 1);
});

test("a key names one purchase: other details are refused, and nothing is charged", async () => {
  const s = stripeAccount();
  await buy({ idempotencyKey: "k1" });
  const out = await buy({ idempotencyKey: "k1" }, 50);
  assert.equal(out.reason, "idempotency_conflict");
  assert.equal(s.charges.length, 1);
});

test("a purchase an operator voided does not stand in for a new one", async () => {
  const s = stripeAccount();
  s.decline = true;
  await buy();
  [...s.invoices.values()][0].status = "void";
  s.decline = false;
  const same = await buy();
  assert.equal(same.status, "refused");
  assert.match(same.message, /new idempotency_key/);
  assert.equal((await buy({ idempotencyKey: "k2" })).status, "charged");
});

test("an emailed invoice asked for twice is one bill, sent again", async () => {
  const s = stripeAccount();
  const first = await buy({ method: "invoice" });
  later(MINUTE);
  const again = await buy({ method: "invoice" });
  assert.equal(again.status, "invoiced");
  assert.equal(again.invoiceId, first.invoiceId);
  assert.equal(again.replayed, true);
  assert.equal(s.invoices.size, 1);
  assert.deepEqual(s.sent, [first.invoiceId, first.invoiceId]);

  s.invoices.get(first.invoiceId).status = "paid";
  assert.equal((await buy({ method: "invoice" })).reason, "duplicate_purchase");
});

test("an auto-reload or a quote of the same size is not this purchase", async () => {
  const s = stripeAccount();
  s.invoices.set("in_reload", { id: "in_reload", status: "paid", created: Math.floor(Date.now() / 1000), metadata: { credits: "2000", auto_reload: "true" } });
  assert.equal((await buy()).status, "charged");
});
