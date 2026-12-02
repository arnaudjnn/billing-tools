// The `billingExempt` org flag: an operator marks one org (a tester, a partner, a demo)
// unmetered without owning its domain. It is the second way into `isBillingExempt`, beside
// a verified domain in `internalDomains` (internal-org.test.mjs pins that one).
//
// Both directions matter, as for domains: the flag must waive billing wherever the domain
// does (the credits gate, the meter), and nothing but the exact value "true" may — and the
// library must never WRITE it, so no customer-reachable path can grant it.

process.env.STRIPE_SECRET_KEY ??= "sk_test_fake";

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { OrganizationDomainState } from "@workos-inc/node";

import { BILLING_EXEMPT_METADATA_KEY, enforceCredits, isBillingExempt, isInternalOrg } from "../dist/auth.js";
import { __setStripeForTests } from "../dist/billing.js";
import { __setWorkOSForTests } from "../dist/workos.js";
import { WorkOSOrgAdapter } from "../dist/adapters/workos-org.js";
import * as index from "../dist/index.js";
import { fakeAdapter, testConfig } from "./helpers.mjs";

afterEach(() => {
  __setStripeForTests(undefined);
  __setWorkOSForTests(null);
});

function untouchableStripe() {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "then") return undefined;
        throw new Error(`Stripe touched (${String(prop)}) for an exempt org`);
      },
    },
  );
}

function flagged(value) {
  const a = fakeAdapter({ metadata: value === undefined ? {} : { [BILLING_EXEMPT_METADATA_KEY]: value } });
  a.reads = { customer: 0, domains: 0 };
  a.getOrgDomains = async () => {
    a.reads.domains++;
    return [];
  };
  a.getBillingCustomerId = async () => {
    a.reads.customer++;
    return "cus_test";
  };
  return a;
}

test("the key is billingExempt, and both names are exported from the package root", () => {
  assert.equal(BILLING_EXEMPT_METADATA_KEY, "billingExempt");
  assert.equal(index.isBillingExempt, isBillingExempt);
  assert.equal(index.isInternalOrg, isBillingExempt, "the old name is an alias, not a second rule");
});

test("the flag exempts an org with no internal domains configured", async () => {
  const a = flagged("true");
  assert.equal(await isBillingExempt(a, "org_1", []), true);
  assert.equal(a.reads.domains, 0, "no list configured: domains are not asked for");
});

test("'true' is read without case or surrounding space", async () => {
  for (const v of ["true", "TRUE", " True "]) {
    assert.equal(await isBillingExempt(flagged(v), "org_1", []), true, JSON.stringify(v));
  }
});

test("anything else is billed: false, 1, yes, empty, absent", async () => {
  for (const v of ["false", "1", "yes", "", "truthy", undefined]) {
    assert.equal(await isBillingExempt(flagged(v), "org_1", ["scartoffie.it"]), false, JSON.stringify(v));
  }
});

test("an adapter without getOrgMetadata falls back to domains only", async () => {
  const a = flagged("true");
  delete a.getOrgMetadata;
  assert.equal(await isBillingExempt(a, "org_1", []), false);
});

test("enforceCredits lets a flagged org through without touching billing", async () => {
  __setStripeForTests(untouchableStripe());
  const a = flagged("true");
  assert.equal(await enforceCredits(a, testConfig, "org_1", "search", 50), null);
  assert.equal(a.reads.customer, 0);
});

test("enforceCredits bills the same org once the flag is removed", async () => {
  __setStripeForTests(untouchableStripe());
  const a = flagged("false");
  await assert.rejects(enforceCredits(a, testConfig, "org_1", "search", 50), /Stripe touched/);
});

// ── WorkOSOrgAdapter: one read for both facts, briefly cached ────────────────

function countingWorkOS(org) {
  const w = {
    reads: 0,
    organizations: {
      async getOrganization(id) {
        w.reads++;
        return { id, ...org };
      },
    },
  };
  return w;
}

test("the WorkOS adapter answers flag and domains from ONE getOrganization, then caches it", async () => {
  const w = countingWorkOS({
    domains: [{ domain: "scartoffie.it", state: OrganizationDomainState.Verified }],
    metadata: { billingExempt: "true" },
  });
  __setWorkOSForTests(w);
  const adapter = new WorkOSOrgAdapter();
  assert.equal(await isBillingExempt(adapter, "org_1", ["scartoffie.it"]), true);
  assert.equal(await isBillingExempt(adapter, "org_1", ["scartoffie.it"]), true);
  assert.equal(w.reads, 1);
  adapter.forget("org_1");
  await isBillingExempt(adapter, "org_1", []);
  assert.equal(w.reads, 2, "forget drops the cached answer");
});

test("on WorkOS, a flagged org is exempt and an unflagged one with a pending domain is not", async () => {
  __setWorkOSForTests(countingWorkOS({ domains: [], metadata: { billingExempt: "true" } }));
  assert.equal(await isBillingExempt(new WorkOSOrgAdapter(), "org_1", []), true);
  __setWorkOSForTests(
    countingWorkOS({ domains: [{ domain: "scartoffie.it", state: OrganizationDomainState.Pending }], metadata: null }),
  );
  assert.equal(await isInternalOrg(new WorkOSOrgAdapter(), "org_2", ["scartoffie.it"]), false);
});

// ── Nothing in the library writes the flag ────────────────────────────────────

function sources(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("no source file writes billingExempt: only an operator sets it", () => {
  const root = new URL("../src/", import.meta.url).pathname;
  const writers = sources(root).filter((p) => {
    // Comments document the flag ("`billingExempt: \"true\"`"); only code can write it.
    const s = readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    // The only legal mentions are the constant's declaration and reads of it.
    return /billingExempt\s*:/.test(s) || /\[BILLING_EXEMPT_METADATA_KEY\]\s*:/.test(s);
  });
  assert.deepEqual(writers, []);
});
