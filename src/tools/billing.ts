import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { BillingAdapter, ResolvedConfig } from "../types.js";
import { enforceAccess, enforceAdmin } from "../auth.js";
import {
  ALL_TOOL_CAPABILITIES,
  DEFAULT_PURCHASE_MAX,
  DEFAULT_PURCHASE_MIN,
  normalizePlans,
  planModel,
  purchaseBounds,
  type PlanCatalog,
  type ToolCapabilities,
} from "../plan-model.js";
import { taxFor } from "../tax.js";
import {
  spendAlertRefusal,
  ensureStripeCustomer,
  getBillingCustomerId,
  getCreditBalance,
  getAutoReloadSettings,
  setAutoReloadSettings,
  getSpendControls,
  setSpendControls,
  createCreditCheckoutSession,
  purchaseCredits,
  quoteCreditPurchase,
  createBillingPortalSession,
  listInvoices,
  getInvoice,
  stripeConfigured,
} from "../billing.js";

const NO_STRIPE = {
  isError: true as const,
  content: [{ type: "text" as const, text: "Billing is not configured (STRIPE_SECRET_KEY unset)." }],
};

// Same shape management.ts and subscription.ts use, so a refusal reads identically
// whichever module raised it.
function err(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/**
 * Per-org top-up settings, resolved at call time.
 *
 * A callback rather than a value because a top-up bought over MCP or the CLI has
 * no address form: the rate has to be derived from what is already known about
 * the customer (their stored billing country / VAT id), which only the app can
 * look up.
 */
export interface TopUpToolOptions {
  /** Stripe TaxRate ids for this org's top-up, e.g. via `taxRatesFor`. */
  taxRates?: (orgId: string) => Promise<string[]> | string[];
  automaticTax?: boolean;
  successUrl?: string;
  cancelUrl?: string;
}

export function registerBillingOnlyTools(
  server: McpServer,
  adapter: BillingAdapter,
  config: ResolvedConfig,
  toolCosts: Record<string, number>,
  /** The catalogue and how to find an org's plan — needed because what one purchase may be
   *  is a PLAN's rule (`replenish.purchase.min`/`max`), not a global constant. */
  plans: PlanCatalog | undefined,
  planFor: (orgId: string) => Promise<string | null>,
  topUp: TopUpToolOptions = {},
  caps: ToolCapabilities = ALL_TOOL_CAPABILITIES,
  /** Whether this deployment can tell anybody anything. `set_spend_controls` refuses an
   *  alert threshold without it, because nothing would read the number. */
  canNotify = false,
) {
  // What one purchase may be. The tool schema is registered once for every plan, so it takes
  // the WIDEST bounds any plan allows and the handler enforces the org's own — a schema that
  // took the narrowest would refuse a purchase the customer's plan permits, and the caller
  // would have no way to tell which rule refused them.
  const bounds = normalizePlans(plans ?? {}).map(purchaseBounds);
  const widest = {
    min: bounds.length ? Math.min(...bounds.map((b) => b.min)) : DEFAULT_PURCHASE_MIN,
    max: bounds.length ? Math.max(...bounds.map((b) => b.max)) : DEFAULT_PURCHASE_MAX,
  };
  /** The org's OWN limits, checked where the plan is known. */
  const withinPlan = async (orgId: string, amount: number) => {
    const model = planModel(plans ?? {}, await planFor(orgId));
    const { min, max } = purchaseBounds(model);
    return amount < min || amount > max
      ? `A single purchase on this plan is between ${min} and ${max}.`
      : null;
  };

  /** The gate on spending the workspace's money — `config.roles.purchase`, in one place so
   *  the two tools that charge a card cannot answer it differently. */
  const purchaser = (action: string) =>
    config.roles?.purchase === "member" ? enforceAccess(adapter) : enforceAdmin(adapter, action);

  // Resolve (or lazily create) the org's Stripe customer.
  const customerId = async (orgId: string): Promise<string> => {
    const existing = await getBillingCustomerId(adapter, orgId);
    if (existing) return existing;
    return ensureStripeCustomer(adapter, orgId, undefined, config);
  };

  // What a top-up is taxed at: the caller's own hooks first (they are per-ORG, which
  // `config.tax` cannot express), then the deployment's declared mode. Both the
  // quote and the charge go through this, so the number quoted is the number
  // charged — the whole point of `quoteCreditPurchase` sharing the rate ids.
  const topUpTax = async (
    orgId: string,
    cid?: string,
  ): Promise<{ taxRates?: string[]; automaticTax?: boolean }> => {
    if (topUp.taxRates) {
      const rates = await topUp.taxRates(orgId);
      if (rates?.length) return { taxRates: rates };
    }
    if (topUp.automaticTax) return { automaticTax: true };
    return taxFor(cid ?? (await getBillingCustomerId(adapter, orgId)), config.tax);
  };

  server.tool(
    "get_credit_balance",
    `Returns your current credit balance, per-tool costs, and auto-reload settings.`,
    {},
    async () => {
      const auth = await enforceAccess(adapter);
      if ("isError" in auth) return auth;
      if (!stripeConfigured()) return NO_STRIPE;
      const cid = await customerId(auth.orgId);
      const balance = await getCreditBalance(cid, config.currency);
      const autoReload = await getAutoReloadSettings(cid);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              { credit_balance: balance, tool_costs: toolCosts, auto_reload: autoReload || { enabled: false } },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // Only when some plan actually sells top-ups (`replenish.purchase`). A
  // wallet-less catalogue that advertised buy_credits sent an agent to a
  // Checkout Session for an allowance the plan cannot replenish.
  if (caps.purchase) {
    server.tool(
      "preview_credit_purchase",
      `What a credit purchase will cost, before buying: credits, tax and total.
Quoted from the same Stripe tax rates buy_credits will charge, so the two agree.`,
      {
        amount: z
          .number()
          .min(widest.min)
          .max(widest.max)
          .describe("Amount in your currency to quote (e.g. 10 = 1000 credits)"),
      },
      async ({ amount }) => {
        const auth = await enforceAccess(adapter);
        if ("isError" in auth) return auth;
        if (!stripeConfigured()) return NO_STRIPE;
        // The quote must read the SAME rates the purchase will carry, or the dialog
        // shows a total the card is not charged.
        const { taxRates } = await topUpTax(auth.orgId);
        const quote = await quoteCreditPurchase(amount, taxRates ?? []);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  credits: quote.credits,
                  subtotal: quote.subtotal,
                  tax: quote.tax,
                  total: quote.total,
                  tax_percent: quote.taxPercent,
                  currency: config.currency,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    );

    server.tool(
      "buy_credits",
      `Purchase credits. 1 unit of currency = 100 credits.

HOW it is paid for is \`method\`, and one of them needs no browser at all:
  saved_card  charge the card already on file, off-session. Returns immediately with the
              credits granted. Refuses \`no_card\` when there is none.
  invoice     Stripe EMAILS a payable invoice. The path for a customer with no card, which
              is what saved_card cannot bootstrap. Credits land when it is paid.
  checkout    a hosted Checkout URL for a human to open (the default).
  embedded    a client secret, only useful to a browser running Stripe.js.

RETRYING: pass \`idempotency_key\` with saved_card or invoice, and send the SAME key if you
call again after a timeout: it returns the first purchase instead of making another. Without
one, an identical purchase within 10 minutes is refused as \`duplicate_purchase\`.`,
      {
        amount: z
          .number()
          .min(widest.min)
          .max(widest.max)
          .describe("Amount in your currency to purchase (e.g. 10 = 1000 credits)"),
        method: z
          .enum(["checkout", "embedded", "saved_card", "invoice"])
          .optional()
          .describe("How to collect it. Default `checkout`"),
        days_until_due: z
          .number()
          .int()
          .min(1)
          .max(90)
          .optional()
          .describe("For `invoice`: how long it stays payable. Default 7"),
        idempotency_key: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Your own name for this purchase (a UUID will do). The same key never buys twice, for 24 hours"),
      },
      async ({ amount, method, days_until_due, idempotency_key }) => {
        // Spending the workspace's money is an owner action, like every other write that
        // costs something (`change_plan`, `assign_seat_type`, `grant_top_up`). This was the
        // one that was not: any member holding an org key could charge the card the owner
        // saved, while the consuming app's own buy button refused them — a rule the frontend
        // enforced and the API did not. `config.roles.purchase: "member"` restores that for
        // a deployment where members hold their own cards.
        const auth = await purchaser("buy_credits");
        if ("isError" in auth) return auth;
        if (!stripeConfigured()) return NO_STRIPE;
        const outside = await withinPlan(auth.orgId, amount);
        if (outside) return err(outside);
        const cid = await customerId(auth.orgId);
        const out = await purchaseCredits(cid, auth.orgId, amount, config, {
          method,
          daysUntilDue: days_until_due,
          idempotencyKey: idempotency_key,
          tax: await topUpTax(auth.orgId, cid),
          successUrl: topUp.successUrl,
          cancelUrl: topUp.cancelUrl,
        });
        // A refusal is an ANSWER here — "no card on file" tells the caller which other
        // method to use — so it comes back as a result with a reason, not as an error the
        // dispatcher turns into a throw.
        if (out.status === "refused") return err(`${out.reason}: ${out.message}`);
        const body =
          out.status === "charged"
            ? {
                status: "charged",
                amount,
                credits: out.credits,
                invoice_id: out.invoiceId,
                ...(out.replayed ? { replayed: true } : {}),
                message: out.replayed
                  ? `This purchase was already made with this idempotency_key. ${out.credits} credits were added then; nothing was charged now.`
                  : `Charged the card on file. ${out.credits} credits added.`,
              }
            : out.status === "invoiced"
              ? {
                  status: "invoiced",
                  amount,
                  credits: out.credits,
                  invoice_id: out.invoiceId,
                  invoice_url: out.hostedInvoiceUrl,
                  due_at: out.dueAt ? new Date(out.dueAt).toISOString() : null,
                  emailed: out.emailed,
                  ...(out.replayed ? { replayed: true } : {}),
                  message: out.paid
                    ? `This invoice was already raised and has been paid. Nothing new was billed.`
                    : out.emailed
                    ? `Stripe emailed the invoice. ${out.credits} credits are added when it is paid.`
                    : `The invoice is payable at invoice_url — Stripe could not email it from this account. ${out.credits} credits are added when it is paid.`,
                }
              : {
                  status: "checkout_created",
                  amount,
                  credits: out.credits,
                  checkout_url: out.url,
                  // Only ever populated for `embedded`, and useless without a browser —
                  // named so nobody mistakes it for something to open.
                  client_secret: out.clientSecret,
                  checkout_session_id: out.sessionId,
                  message: out.url
                    ? `Open this URL to purchase ${out.credits} credits.`
                    : `Mount this client secret with Stripe.js to purchase ${out.credits} credits.`,
                };
        return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] };
      },
    );
  }

  // Gated the same way, on `replenish.autoReload`.
  if (caps.autoReload) {
    server.tool(
      "set_auto_reload",
      `Configure automatic credit reload. When your balance drops to or below the threshold
after a tool call, your saved card is charged to bring the balance back to reload_to.
Requires a saved card (use buy_credits first).`,
      {
        enabled: z.boolean().describe("Enable or disable auto-reload"),
        threshold: z.number().min(0).describe("Balance threshold that triggers reload"),
        reload_to: z.number().min(1).describe("Target balance after reload"),
      },
      async ({ enabled, threshold, reload_to }) => {
        // Arming a charge that repeats without anybody present is the same act as making
        // one, so it answers to the same rule.
        const auth = await purchaser("set_auto_reload");
        if ("isError" in auth) return auth;
        if (!stripeConfigured()) return NO_STRIPE;
        if (reload_to <= threshold) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: "reload_to must be greater than threshold." }],
          };
        }
        const cid = await customerId(auth.orgId);
        await setAutoReloadSettings(cid, threshold, reload_to, enabled);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  status: "ok",
                  auto_reload: { enabled, threshold, reload_to },
                  message: enabled
                    ? `Auto-reload enabled: at <=${threshold} credits, recharge to ${reload_to}.`
                    : "Auto-reload disabled.",
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    );
  }

  // ── The customer's own ceiling ─────────────────────────────────────────────
  //
  // Ungated, and on purpose. A spend limit FUNDS nothing and only refuses, so it
  // needs no `replenish` and no plan: a free workspace can cap its own consumption
  // exactly like a subscribed one. All it needs is the Stripe customer the limit
  // lives on.
  //
  // These exist because the parity rule was broken here, in the direction it was
  // written to catch: `getSpendControls` / `setSpendControls` were a library
  // function and a billing screen and nothing else. The cost was specific, not
  // theoretical — `describeDenial` answers `spend_limit_reached` by telling the
  // caller this is the one limit they can raise themselves, which is useless advice
  // to an agent with no tool to raise it with.
  server.tool(
    "get_spend_controls",
    `Your workspace's own monthly spending ceiling and the alert thresholds set on it.
This is the limit YOU control, distinct from the plan's rate limits. For how much of
it is already used and when it resets, call get_usage_limits (the ceiling appears
there as a window with kind "spend").`,
    {},
    async () => {
      const auth = await enforceAccess(adapter);
      if ("isError" in auth) return auth;
      if (!stripeConfigured()) return NO_STRIPE;
      const controls = await getSpendControls(await customerId(auth.orgId));
      // The EFFECTIVE ceiling, which is what the meter enforces: the customer's own, else
      // the deployment's default. Reporting `null` while `resolveAllowance` applies a
      // default would be a settings screen contradicting the gate.
      const effective = controls.limitCredits ?? config.spendLimit?.defaultCredits ?? null;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                // Named `_credits` like the metadata keys they come from, because a
                // bare `limit` next to `buy_credits` (which takes CURRENCY) is the
                // one ambiguity worth spending two words to remove.
                limit_credits: effective,
                /** Whose ceiling this is — the customer set one, or the deployment's
                 *  default applies. A UI shows the second differently. */
                limit_source: controls.limitCredits != null ? "customer" : "default",
                limit_required: config.spendLimit?.required,
                alert_credits: controls.alertCredits,
                window: "calendar_month",
                currency: config.currency,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "set_spend_controls",
    `Set your workspace's monthly spending ceiling, in CREDITS, and/or the thresholds to
be warned at. Pass only the field you want to change; omitting one leaves it alone.
Pass limit_credits: 0 to remove the ceiling entirely, and alert_credits: [] to clear
every threshold. The window is the calendar month, even on an annual plan.`,
    {
      // 0 is the clear, and `null` is deliberately NOT accepted: `dispatchTool`
      // strips null/undefined arguments before validation (dispatch.ts), so a
      // nullable field would be dropped on the REST and CLI paths and read as
      // "leave it alone" — the caller's clear would silently not happen, while the
      // same call over raw MCP worked. One spelling that behaves identically on
      // every surface beats two where one quietly doesn't.
      limit_credits: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Credits allowed per calendar month. 0 removes the ceiling"),
      alert_credits: z
        .array(z.number().int().min(1))
        .optional()
        .describe("Credit thresholds to warn at, any order. [] clears them"),
    },
    async ({ limit_credits, alert_credits }) => {
      // The ceiling governs what the whole workspace may consume, so raising it is
      // an owner action wherever the caller is a known person — the same reasoning
      // as assign_seat_type. With only an org key in play there is no principal and
      // this allows, so a headless agent is unaffected.
      const auth = await enforceAdmin(adapter, "set_spend_controls");
      if ("isError" in auth) return auth;
      if (!stripeConfigured()) return NO_STRIPE;
      if (limit_credits === undefined && alert_credits === undefined) {
        return err("Pass limit_credits and/or alert_credits — there is nothing to change.");
      }
      // A threshold nobody can deliver is a setting that lies. See `spendAlertRefusal`.
      const undeliverable = spendAlertRefusal(canNotify, alert_credits);
      if (undeliverable) return err(undeliverable);
      // Built key-by-key because `setSpendControls` distinguishes an ABSENT field
      // ("leave it") from a null one ("clear it") with `in`. Spreading both
      // unconditionally would clear whichever the caller did not mention.
      const input: { limitCredits?: number | null; alertCredits?: number[] } = {};
      // 0 arrives as 0 and `setSpendControls` stores it as "" — the Stripe metadata
      // clear — never as "0", which would read back as a ceiling of zero and refuse
      // every call in the workspace.
      if (limit_credits !== undefined) input.limitCredits = limit_credits;
      if (alert_credits !== undefined) input.alertCredits = alert_credits;

      // A required ceiling cannot be removed, only changed. Without this the tool could
      // clear what the meter then re-applies from config on the next call — the customer
      // reads "no limit" and is refused at the old one, which is the worst of both.
      if (
        config.spendLimit?.required &&
        "limitCredits" in input &&
        !(input.limitCredits && input.limitCredits > 0)
      ) {
        return err(
          `This deployment requires a monthly ceiling: set limit_credits above 0 (the default is ${config.spendLimit?.defaultCredits}).`,
        );
      }
      const cid = await customerId(auth.orgId);
      await setSpendControls(cid, input);
      // Read back rather than echoing the request: 0 is stored as a cleared key and
      // the thresholds come back sorted and de-junked, so what the caller asked for
      // is not always what is now in force.
      const controls = await getSpendControls(cid);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                status: "ok",
                limit_credits: controls.limitCredits,
                alert_credits: controls.alertCredits,
                window: "calendar_month",
                message:
                  controls.limitCredits === null
                    ? "No monthly spending ceiling."
                    : `Ceiling: ${controls.limitCredits} credits per calendar month.`,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "get_billing_portal",
    `Get a Stripe billing-portal URL to manage your subscription (upgrade, downgrade, cancel),
update your payment method, and view invoices. Returns a short-lived link.

Pass \`flow\` to land the customer directly on one screen — \`payment_method_update\` is how
you get a card ADDED when you have no browser of your own: you cannot confirm a SetupIntent,
but you can hand a person a link that opens on the card form.`,
    {
      return_url: z.string().url().optional().describe("Where to send the user back to after the portal (defaults to the app)"),
      flow: z
        .enum(["payment_method_update", "subscription_cancel", "subscription_update"])
        .optional()
        .describe("Open a specific portal flow instead of the portal home"),
    },
    async ({ return_url, flow }) => {
      const auth = await enforceAccess(adapter);
      if ("isError" in auth) return auth;
      if (!stripeConfigured()) return NO_STRIPE;
      const cid = await customerId(auth.orgId);
      // The two subscription flows need a subscription id and Stripe 400s without one, so
      // it is read here rather than asked of the caller — an agent knows the org, not the
      // `sub_…`. No subscription and a subscription flow requested is a refusal with a
      // reason, not a Stripe error surfaced raw.
      const subscriptionId =
        flow && flow !== "payment_method_update"
          ? ((await adapter.getSubscription?.(auth.orgId))?.subscriptionId ?? null)
          : null;
      if (flow && flow !== "payment_method_update" && !subscriptionId) {
        return err(`No subscription to ${flow.replace("subscription_", "")} — this workspace has none.`);
      }
      const url = await createBillingPortalSession(cid, return_url ?? config.baseUrl, {
        flow,
        ...(subscriptionId ? { subscriptionId } : {}),
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                status: "portal_created",
                portal_url: url,
                flow: flow ?? "home",
                message:
                  flow === "payment_method_update"
                    ? "Open this URL to add or update the card on file."
                    : "Open this URL to manage billing.",
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "list_invoices",
    `Returns your recent invoices with amounts, dates, status (paid/open), and links to view/download PDFs.`,
    { limit: z.number().min(1).max(100).optional().default(10).describe("Number to return (default 10)") },
    async ({ limit }) => {
      const auth = await enforceAccess(adapter);
      if ("isError" in auth) return auth;
      if (!stripeConfigured()) return NO_STRIPE;
      // A READ never provisions: an org that never paid has no customer and so no invoices.
      // `customerId` would create one (and its welcome credits) just to answer "none".
      const cid = await getBillingCustomerId(adapter, auth.orgId);
      const invoices = cid ? await listInvoices(cid, limit) : [];
      return { content: [{ type: "text" as const, text: JSON.stringify({ invoices }, null, 2) }] };
    },
  );

  // Not found and not yours are the SAME answer here (getInvoice checks the
  // customer), so an invoice id from another org tells the caller nothing.
  const NOT_FOUND = {
    isError: true as const,
    content: [{ type: "text" as const, text: "No such invoice." }],
  };

  server.tool(
    "view_invoice",
    `Returns one invoice by id: amount, status, date, and a hosted link to view it in the browser.`,
    { invoice_id: z.string().describe("Invoice id (in_…) or auto-reload charge id (ch_…)") },
    async ({ invoice_id }) => {
      const auth = await enforceAccess(adapter);
      if ("isError" in auth) return auth;
      if (!stripeConfigured()) return NO_STRIPE;
      // No customer, no invoices — and never a customer created to say so.
      const cid = await getBillingCustomerId(adapter, auth.orgId);
      if (!cid) return NOT_FOUND;
      const invoice = await getInvoice(cid, invoice_id);
      if (!invoice) return NOT_FOUND;
      return { content: [{ type: "text" as const, text: JSON.stringify({ invoice }, null, 2) }] };
    },
  );

  server.tool(
    "download_invoice",
    `Returns a direct PDF link for one invoice. Drafts and auto-reload receipts have no PDF;
use view_invoice for those.`,
    { invoice_id: z.string().describe("Invoice id (in_…)") },
    async ({ invoice_id }) => {
      const auth = await enforceAccess(adapter);
      if ("isError" in auth) return auth;
      if (!stripeConfigured()) return NO_STRIPE;
      // No customer, no invoices — and never a customer created to say so.
      const cid = await getBillingCustomerId(adapter, auth.orgId);
      if (!cid) return NOT_FOUND;
      const invoice = await getInvoice(cid, invoice_id);
      if (!invoice) return NOT_FOUND;
      if (!invoice.invoice_pdf) {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  status: "no_pdf",
                  invoice_url: invoice.invoice_url,
                  message:
                    invoice.type === "auto_reload"
                      ? "An auto-reload charge has a receipt page, not a PDF. Open invoice_url."
                      : "This invoice has no PDF yet (it is still a draft). Open invoice_url.",
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                status: "ok",
                invoice_id: invoice.id,
                number: invoice.number,
                pdf_url: invoice.invoice_pdf,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
