import {
  BadRequestException,
  DomainDataState,
  NotFoundException,
  OrganizationDomainState,
  UnprocessableEntityException,
  type WorkOS,
} from "@workos-inc/node";
import type { BillingAdapter, BillingUser, ApiKeyInfo, OrgMember } from "../types.js";
import { getWorkOS } from "../workos.js";
import { ADMIN_ROLE_SLUG } from "../workos-setup.js";

// Built-in adapter: WorkOS is the source of truth. Workspace = WorkOS
// Organization, API keys = WorkOS Organization API Keys, Stripe customer id =
// the native org.stripeCustomerId. Targets @workos-inc/node v10 (org api-key
// methods live on `apiKeys.*`; `apiKeys.createValidation` replaces v8's
// `validateApiKey`).
//
// Two patterns, one class:
//  - Pattern A (WorkOS-only): no `map`. The adapter's `orgId` IS the WorkOS org
//    id. Zero extra storage.
//  - Pattern B (WorkOS + DB mirror): pass `map`. The adapter's `orgId` is the
//    app's own id (e.g. a "ws_…" workspace); the map resolves it to a WorkOS
//    org for every call, so the DB row and WorkOS stay 1:1. Pass `ensureOrg` to
//    own org creation (create the mirror row + membership) since that step is
//    app-specific.

/** Bidirectional id map between the app's `orgId` and the WorkOS org id. */
export interface WorkOSOrgMap {
  /** app orgId → WorkOS org id (create/reconcile-on-read as needed). */
  toWorkosOrgId(orgId: string): Promise<string>;
  /** WorkOS org id → app orgId, or null if it maps to nothing. */
  toOrgId(workosOrgId: string): Promise<string | null>;
}

export interface WorkOSOrgAdapterOptions {
  apiKey?: string;
  clientId?: string;
  /** Key name for new keys. Default "API Key". */
  keyName?: string;
  /** DB-mirror id map. Omit for a WorkOS-only app (identity mapping). */
  map?: WorkOSOrgMap;
  /** Override org creation (e.g. also insert the mirror workspace row +
   *  membership). Omit to use the default (company-domain org + verified
   *  domain + membership). */
  ensureOrg?: (user: BillingUser) => Promise<{ orgId: string }>;
  /**
   * Optional company enrichment for an auto-created org's name and logo, from the
   * new user's email domain.
   *
   * **Off by default, and that default is the point.** This used to call
   * api.clearout.io unconditionally, which meant every deployment using this
   * adapter sent its customers' email domains to an unrelated third party — on the
   * critical path of creating a workspace, with no env var to notice it by, no way
   * to switch it off, and nothing in the docs saying it happened. A nicer org name
   * is not worth doing that silently on someone else's behalf.
   *
   * Opt in with the shipped helper, which is the same call made explicit:
   *
   *     new WorkOSOrgAdapter({ enrichOrg: lookupCompany })
   *
   * Or pass your own, resolving from records you already hold. Without it the org
   * is named after the domain — "acme.com" rather than "Acme".
   */
  enrichOrg?: (domain: string) => Promise<{ name?: string; logoUrl?: string } | null>;
}

// Two lookups this adapter repeats on nearly every call, both settled for the
// life of an org: the app-id → WorkOS-org-id mapping (a workspace's org never
// changes) and the Stripe customer pointer (an org gets one, once). Left
// uncached they are a WorkOS round trip — and, under Pattern B, a DB query too —
// on the critical path of every page that touches billing. Measured on a
// checkout page: ~670ms of the server render, spent re-reading a string.
//
// Per process, so a fresh instance simply repeats the read once. Only POSITIVE
// results are stored: "this org has no customer yet" is the one answer that
// changes, and caching it would hide the customer created a moment later.
// `setBillingCustomerId` writes through, and `forget` exists for the rest.
const CACHE_MAX = 2_000;
/** How long a billing-exempt answer is reused: the delay before setting or removing
 *  the `billingExempt` flag takes effect in a running process. */
export const EXEMPTION_TTL_MS = 60_000;

/** WorkOS's per-org metadata key limit, validated on the MERGED object. */
const ORG_METADATA_MAX_KEYS = 10;
/** What a write must never lose to the budget: subscription state and the pending plan. */
const ESSENTIAL_ORG_KEYS = new Set([
  "subscriptionStatus",
  "stripeSubscriptionId",
  "subscriptionPeriodStart",
  "subscriptionPeriodEnd",
  "plan",
  "subscriptionSeatCounts",
  "subscriptionSeats",
  "pendingPlan",
  "pendingPlanAt",
  "stripeCustomerId",
]);
/** The one key evicted to make room for an essential write: alert dedupe records, whose
 *  loss can at worst re-send an alert. Never the request queues — they hold open asks. */
const EVICTABLE_ORG_KEY = "btAlerts";
/** Legacy org maps superseded by per-member stores — see `seats.ts` and `topup.ts`. */
const LEGACY_SEATS_KEY = "seatAssignments";
const LEGACY_GRANTS_KEY = "topUpGrants";
const MEMBER_SEATS_KEY = "btSeatType";
const MEMBER_GRANTS_KEY = "btTopUpGrants";

/** A metadata write refused because the org has no key left for it. */
export class MetadataBudgetError extends Error {
  constructor(
    readonly orgId: string,
    readonly keys: string[],
    readonly wouldHold: number,
  ) {
    super(
      `Organization ${orgId} metadata is full (${wouldHold} of ${ORG_METADATA_MAX_KEYS} keys): ` +
        `could not store ${keys.join(", ")}. Remove keys the app no longer reads.`,
    );
    this.name = "MetadataBudgetError";
  }
}

function remember(cache: Map<string, string>, key: string, value: string): string {
  // A plain FIFO cap. An LRU would be better and is not worth a dependency for
  // a map of id strings that is only unbounded in theory.
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

export class WorkOSOrgAdapter implements BillingAdapter {
  private apiKey?: string;
  private clientId?: string;
  private map?: WorkOSOrgMap;
  private ensureOrg?: (user: BillingUser) => Promise<{ orgId: string }>;
  private enrichOrg?: (domain: string) => Promise<{ name?: string; logoUrl?: string } | null>;
  private widCache = new Map<string, string>();
  private customerCache = new Map<string, string>();
  // Exemption is NOT settled for the life of an org (an operator flips the flag), so
  // unlike the two caches above it expires: a change is honoured within a minute,
  // and a burst of metered calls costs one WorkOS read, not one each.
  private exemptionCache = new Map<string, { at: number; facts: { verifiedDomains: string[]; metadata: Record<string, string> } }>();

  constructor(opts: WorkOSOrgAdapterOptions = {}) {
    this.apiKey = opts.apiKey;
    this.clientId = opts.clientId;
    this.map = opts.map;
    this.ensureOrg = opts.ensureOrg;
    this.enrichOrg = opts.enrichOrg;
  }

  // The shared, lazily-memoized client (see workos.ts). With no explicit creds
  // this is the process-wide singleton; explicit creds get their own client.
  private get workos(): WorkOS {
    return getWorkOS({ apiKey: this.apiKey, clientId: this.clientId });
  }

  /** app orgId → WorkOS org id (identity when no map is configured). */
  private async wid(orgId: string): Promise<string> {
    if (!this.map) return orgId;
    const hit = this.widCache.get(orgId);
    if (hit) return hit;
    return remember(this.widCache, orgId, await this.map.toWorkosOrgId(orgId));
  }

  /** Drop what's cached for an org (its WorkOS org id and Stripe customer
   *  pointer) — or for every org when called with no argument. Needed only if
   *  an org is re-pointed at a different WorkOS org or Stripe customer, which
   *  the normal writes here already handle. */
  forget(orgId?: string): void {
    if (orgId === undefined) {
      this.widCache.clear();
      this.customerCache.clear();
      this.exemptionCache.clear();
      return;
    }
    this.widCache.delete(orgId);
    this.customerCache.delete(orgId);
    this.exemptionCache.delete(orgId);
  }

  async validateApiKey(token: string): Promise<{ orgId: string; keyId?: string } | null> {
    try {
      const { apiKey } = await this.workos.apiKeys.createValidation({ value: token });
      if (!apiKey) return null;
      const workosOrgId = apiKey.owner.id;
      const orgId = this.map ? await this.map.toOrgId(workosOrgId) : workosOrgId;
      // The validation already tells us WHICH key this was, and passing it on is
      // what makes per-key attribution possible at all — see `validateApiKey` on
      // the seam. It was being thrown away one line before the meter needed it.
      return orgId ? { orgId, keyId: apiKey.id } : null;
    } catch (e) {
      // Null only when WorkOS REJECTED the value: not found, or not a well-formed key.
      // Everything else — a network error, a 5xx, a rate limit, our own WorkOS key
      // refused — is "could not tell" and propagates, so the route answers 503 rather
      // than telling a caller with a good key that it is invalid.
      if (
        e instanceof NotFoundException ||
        e instanceof UnprocessableEntityException ||
        e instanceof BadRequestException
      ) {
        return null;
      }
      throw e;
    }
  }

  async getOrgDomains(orgId: string): Promise<string[]> {
    const org = await this.workos.organizations.getOrganization(await this.wid(orgId));
    // Only VERIFIED domains count — a pending/failed domain must not unlock the
    // internal-org unmetered path (see auth.ts isInternalOrg).
    return org.domains
      .filter((d) => d.state === OrganizationDomainState.Verified)
      .map((d) => d.domain);
  }

  /** Verified domains + metadata from ONE getOrganization: the billing-exempt check
   *  runs on every metered call, and two fetches of the same org were one too many.
   *  Cached per org for EXEMPTION_TTL_MS. */
  async getOrgExemptionFacts(orgId: string): Promise<{ verifiedDomains: string[]; metadata: Record<string, string> }> {
    const hit = this.exemptionCache.get(orgId);
    if (hit && Date.now() - hit.at < EXEMPTION_TTL_MS) return hit.facts;
    const org = await this.workos.organizations.getOrganization(await this.wid(orgId));
    const facts = {
      verifiedDomains: org.domains.filter((d) => d.state === OrganizationDomainState.Verified).map((d) => d.domain),
      metadata: (org.metadata as Record<string, string> | null | undefined) ?? {},
    };
    if (this.exemptionCache.size >= CACHE_MAX) this.exemptionCache.clear();
    this.exemptionCache.set(orgId, { at: Date.now(), facts });
    return facts;
  }

  async getBillingCustomerId(orgId: string): Promise<string | null> {
    const hit = this.customerCache.get(orgId);
    if (hit) return hit;
    const org = await this.workos.organizations.getOrganization(await this.wid(orgId));
    // Native field first (v10); fall back to the legacy metadata pointer so
    // apps that stored it in metadata under v8 don't orphan their customer.
    const customerId =
      org.stripeCustomerId ||
      (org.metadata as Record<string, string> | undefined)?.stripeCustomerId ||
      null;
    return customerId ? remember(this.customerCache, orgId, customerId) : null;
  }

  async setBillingCustomerId(orgId: string, customerId: string): Promise<void> {
    await this.workos.organizations.updateOrganization({
      organization: await this.wid(orgId),
      stripeCustomerId: customerId,
    });
    remember(this.customerCache, orgId, customerId);
  }

  async ensureOrgForUser(user: BillingUser): Promise<{ orgId: string }> {
    if (this.ensureOrg) return this.ensureOrg(user);
    const memberships = await this.workos.userManagement.listOrganizationMemberships({ userId: user.id });
    if (memberships.data.length > 0) return { orgId: memberships.data[0].organizationId };

    const domain = user.email.split("@")[1];
    // No enricher configured means no outbound call: the domain is the name.
    const company = this.enrichOrg ? await this.enrichOrg(domain) : null;
    const org = await this.workos.organizations.createOrganization({
      name: company?.name || domain,
      domainData: [{ domain, state: DomainDataState.Verified }],
      metadata: company?.logoUrl ? { logoUrl: company.logoUrl } : undefined,
    });
    await this.workos.userManagement.createOrganizationMembership({
      organizationId: org.id,
      userId: user.id,
    });
    return { orgId: org.id };
  }

  async mintApiKey(orgId: string, name: string, _createdBy?: string): Promise<{ id: string; value: string }> {
    const key = await this.workos.apiKeys.createOrganizationApiKey({
      organizationId: await this.wid(orgId),
      name,
    });
    return { id: key.id, value: key.value };
  }

  async listApiKeys(orgId: string): Promise<ApiKeyInfo[]> {
    const paginatable = await this.workos.apiKeys.listOrganizationApiKeys({
      organizationId: await this.wid(orgId),
    });
    const keys = await paginatable.autoPagination();
    // WorkOS returns createdAt/lastUsedAt/permissions on every key; pass them
    // through so a management UI can show "created"/"last used"/scope columns
    // without a second round trip.
    return keys.map((k) => ({
      id: k.id,
      name: k.name,
      obfuscatedValue: k.obfuscatedValue,
      createdAt: k.createdAt,
      lastUsedAt: k.lastUsedAt ?? null,
      permissions: k.permissions ?? [],
    }));
  }

  /** Revoke by raw token value (RFC 7009): validate → key id → hard delete. */
  async revokeApiKeyByToken(token: string): Promise<boolean> {
    try {
      const { apiKey } = await this.workos.apiKeys.createValidation({ value: token });
      if (!apiKey) return false;
      await this.workos.apiKeys.deleteApiKey(apiKey.id);
      return true;
    } catch {
      return false;
    }
  }

  /** Create an org with no user (auth.md anonymous). No verified domain, so it
   *  never satisfies the internal-org unmetered check. Returns the WorkOS org id
   *  as `orgId` (Pattern A). With a `map` configured there's no mirror row, so
   *  prefer disabling anonymous for mirror apps (identityTypes without it). */
  async createAnonymousOrg(opts: { name: string; metadata?: Record<string, string> }): Promise<{ orgId: string }> {
    const org = await this.workos.organizations.createOrganization({
      name: opts.name,
      metadata: opts.metadata,
    });
    const orgId = this.map ? (await this.map.toOrgId(org.id)) ?? org.id : org.id;
    return { orgId };
  }

  async revokeApiKey(orgId: string, id: string): Promise<{ id: string; name: string } | null> {
    // Full-list scope check (all pages) so a key on a later page isn't mistaken
    // for "not found"; the SDK delete needs only the id.
    const paginatable = await this.workos.apiKeys.listOrganizationApiKeys({
      organizationId: await this.wid(orgId),
    });
    const keys = await paginatable.autoPagination();
    const target = keys.find((k) => k.id === id);
    if (!target) return null;
    await this.workos.apiKeys.deleteApiKey(id);
    return { id: target.id, name: target.name };
  }

  // ── Subscription state + seats (org metadata; used by the billing-sync) ────

  /** Active-member count for the org (per-seat credit grants + seat limits).
   *  Auto-paginates so orgs with >100 members aren't undercounted. */
  async memberCount(orgId: string): Promise<number> {
    return (await this.listMemberIds(orgId)).length;
  }

  /** Active member ids. What a read has to enumerate over once a per-member record
   *  lives on the member rather than in one org value — see `seats.ts`. */
  async listMemberIds(orgId: string): Promise<string[]> {
    const paginatable = await this.workos.userManagement.listOrganizationMemberships({
      organizationId: await this.wid(orgId),
      statuses: ["active"],
    });
    const members = await paginatable.autoPagination();
    return members.map((m) => m.userId);
  }

  /**
   * Members WITH their roles, in two paginated reads rather than N+1.
   *
   * `listOrganizationMemberships` carries the role and nothing else about the person;
   * `listUsers({ organizationId })` carries the email and the name and nothing about the
   * role. So both, joined on the user id — a `getUser` per member would be one HTTP request
   * per person on a screen that exists to show all of them.
   *
   * Every status, not just active: an invited-but-not-accepted membership is a seat already
   * promised, and a members list that hides them makes an owner wonder where the invitation
   * went. `status` is on each row so a caller can tell them apart.
   */
  async listMembers(orgId: string): Promise<OrgMember[]> {
    const wid = await this.wid(orgId);
    const [memberships, users] = await Promise.all([
      this.workos.userManagement
        .listOrganizationMemberships({ organizationId: wid })
        .then((p) => p.autoPagination()),
      this.workos.userManagement
        .listUsers({ organizationId: wid })
        .then((p) => p.autoPagination())
        .catch((): never[] => []), // a members list is still useful without the emails
    ]);
    const byId = new Map(users.map((u) => [u.id, u]));
    return memberships.map((m) => {
      const u = byId.get(m.userId);
      const name = [u?.firstName, u?.lastName].filter(Boolean).join(" ");
      return {
        userId: m.userId,
        email: u?.email ?? null,
        name: name || null,
        roleSlug: m.role?.slug ?? null,
        status: m.status as OrgMember["status"],
        createdAt: m.createdAt,
      };
    });
  }

  /** Move a member between roles. The last-admin rule is NOT here — it is in `members.ts`,
   *  so a consumer's own screen and a tool refuse identically. */
  async setMemberRole(orgId: string, userId: string, roleSlug: string): Promise<void> {
    const id = await this.membershipId(orgId, userId);
    if (!id) throw new Error(`${userId} is not a member of ${orgId}`);
    await this.workos.userManagement.updateOrganizationMembership(id, { roleSlug });
  }

  /** Drop a membership. The USER survives — they may belong to other workspaces, and
   *  deleting a person because they left one team is not this call's business. */
  async removeMember(orgId: string, userId: string): Promise<void> {
    const id = await this.membershipId(orgId, userId);
    // Already gone is the outcome the caller asked for.
    if (id) await this.workos.userManagement.deleteOrganizationMembership(id);
  }

  /** The membership row id, which is what WorkOS's role/delete calls take. */
  private async membershipId(orgId: string, userId: string): Promise<string | null> {
    const r = await this.workos.userManagement.listOrganizationMemberships({
      organizationId: await this.wid(orgId),
      userId,
      limit: 1,
    });
    return r.data[0]?.id ?? null;
  }

  async getSubscription(orgId: string): Promise<{
    plan: string | null;
    status: string | null;
    subscriptionId: string | null;
    periodStart: string | null;
    periodEnd: string | null;
    seats: number | null;
    seatCounts: Record<string, number> | null;
  }> {
    const org = await this.workos.organizations.getOrganization(await this.wid(orgId));
    const m = (org.metadata ?? {}) as Record<string, string>;
    // ONE key holds the per-type breakdown and the total is its sum, rather than a
    // key for each: the org map allows ten in total and the library already writes
    // nine, so a second seat key would leave a consuming app none.
    const seatCounts = parseSeatCounts(m.subscriptionSeatCounts);
    const summed = seatCounts
      ? Object.values(seatCounts).reduce((a, b) => a + b, 0)
      : // Back-compat: 2.11.0 wrote a bare total under its own key.
        Number.parseInt(m.subscriptionSeats ?? "", 10);
    return {
      plan: m.plan ?? null,
      status: m.subscriptionStatus ?? null,
      subscriptionId: m.stripeSubscriptionId ?? null,
      // An included allowance is measured over the subscription window, so the
      // START matters as much as the renewal date.
      periodStart: m.subscriptionPeriodStart ?? null,
      periodEnd: m.subscriptionPeriodEnd ?? null,
      // Junk reads as null, which falls back to the active member count rather
      // than to a pool of one seat.
      seats: Number.isFinite(summed) && summed > 0 ? summed : null,
      seatCounts,
    };
  }

  /** Write subscription state onto the org metadata. `plan: undefined` leaves
   *  the plan as-is; `null` clears it (back to the default plan). */
  async setSubscription(
    orgId: string,
    sub: {
      plan?: string | null;
      status: string | null;
      subscriptionId: string | null;
      periodStart?: string | null;
      periodEnd: string | null;
      seats?: number | null;
      seatCounts?: Record<string, number> | null;
    },
  ): Promise<void> {
    const wid = await this.wid(orgId);
    // WorkOS metadata updates MERGE (measured, orgs and users alike): a key
    // omitted from the patch is KEPT, and only an explicit null deletes it. The
    // old shape here — read, merge locally, delete the key, send the remainder —
    // therefore never deleted anything: the server merged the remainder back
    // over the existing object and the "deleted" key survived. Every clear this
    // adapter ever issued (pendingPlan after a resume, an emptied member store,
    // a retired key) silently no-oped. So deletions are SENT as nulls, and the
    // read-modify-write goes away — the server's merge is the merge.
    const metadata: Record<string, string | null> = {};
    const set = (k: string, v: string | null | undefined) => {
      if (v === undefined) return;
      metadata[k] = v === null || v === "" ? null : v;
    };
    set("subscriptionStatus", sub.status);
    set("stripeSubscriptionId", sub.subscriptionId);
    set("subscriptionPeriodStart", sub.periodStart);
    set("subscriptionPeriodEnd", sub.periodEnd);
    set("plan", sub.plan);
    // The breakdown, from which the total is derived on read — see getSubscription.
    // A caller that only knows the total gets a single synthetic entry, so the one
    // key is always the source of truth and the two can never disagree.
    const counts =
      sub.seatCounts ?? (sub.seats != null ? { total: sub.seats } : sub.seatCounts);
    set("subscriptionSeatCounts", counts == null ? counts : JSON.stringify(counts));
    // Retired in favour of the key above; cleared so it cannot be read as a stale
    // total after seats change, and so the key budget goes back to nine.
    set("subscriptionSeats", null);
    await this.writeOrgMetadata(orgId, wid, metadata);
  }

  // ── Metering support (org metadata as the store; no separate DB) ───────────

  async getOrgMetadata(orgId: string): Promise<Record<string, string>> {
    const org = await this.workos.organizations.getOrganization(await this.wid(orgId));
    return (org.metadata as Record<string, string>) ?? {};
  }

  /** Merge a patch into the org metadata (null/"" deletes the key). The MERGE is
   *  the server's own (WorkOS keeps omitted keys — measured), so the patch goes
   *  as-is with deletions spelled as null; see setSubscription's note. */
  async setOrgMetadata(orgId: string, patch: Record<string, string | null>): Promise<void> {
    const wid = await this.wid(orgId);
    const metadata: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(patch)) metadata[k] = v === null || v === "" ? null : v;
    await this.writeOrgMetadata(orgId, wid, metadata);
  }

  /**
   * Every org metadata write, kept inside WorkOS's 10-KEY budget.
   *
   * WorkOS validates the MERGED object, so an org already holding ten keys refuses ANY write
   * that adds one — and the subscription sync shares that object with the request queue, the
   * alert ledger and whatever the app stores. Counted, the library's own keys alone reach
   * eleven on an org that has been through every feature, so this was a matter of time:
   *
   *   1. LEGACY keys are migrated out first. `seatAssignments` and `topUpGrants` predate the
   *      per-member stores and are only ever READ now; each entry a member does not already
   *      have is copied onto that member, and the org key is deleted. Read semantics are
   *      unchanged (the member's own record always won), and the two keys stop counting.
   *   2. If the write would still overflow, the ESSENTIAL part goes first — subscription
   *      state, the pending plan, deletions — evicting the alert ledger if that is what it
   *      takes (losing it can at worst re-send an alert). The rest is then written if it
   *      fits, and otherwise refused with `MetadataBudgetError` naming the key: one feature
   *      fails loudly instead of the whole update failing silently.
   */
  private async writeOrgMetadata(
    orgId: string,
    wid: string,
    patch: Record<string, string | null>,
  ): Promise<void> {
    const org = await this.workos.organizations.getOrganization(wid);
    const current = ((org.metadata ?? {}) as Record<string, string>);
    const migrated = await this.migrateLegacyKeys(orgId, current);
    const full: Record<string, string | null> = { ...migrated, ...patch };

    const keysAfter = (base: Record<string, string>, p: Record<string, string | null>) => {
      const keys = new Set(Object.keys(base));
      for (const [k, v] of Object.entries(p)) (v === null ? keys.delete(k) : keys.add(k));
      return keys;
    };
    const send = (p: Record<string, string | null>) =>
      this.workos.organizations.updateOrganization({
        organization: wid,
        // The SDK types metadata as Record<string, string>; the API accepts and REQUIRES
        // null for deletion. Typed around, deliberately.
        metadata: p as unknown as Record<string, string>,
      });

    if (keysAfter(current, full).size <= ORG_METADATA_MAX_KEYS) {
      if (Object.keys(full).length) await send(full);
      return;
    }

    const essential: Record<string, string | null> = {};
    const optional: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(full)) {
      (v === null || ESSENTIAL_ORG_KEYS.has(k) ? essential : optional)[k] = v;
    }
    let after = keysAfter(current, essential);
    if (after.size > ORG_METADATA_MAX_KEYS && after.has(EVICTABLE_ORG_KEY) && !(EVICTABLE_ORG_KEY in full)) {
      essential[EVICTABLE_ORG_KEY] = null;
      after = keysAfter(current, essential);
    }
    if (after.size > ORG_METADATA_MAX_KEYS) {
      throw new MetadataBudgetError(orgId, Object.keys(essential).filter((k) => essential[k] !== null), after.size);
    }
    if (Object.keys(essential).length) await send(essential);
    if (!Object.keys(optional).length) return;
    const final = keysAfter(Object.fromEntries([...after].map((k) => [k, "x"])), optional);
    if (final.size > ORG_METADATA_MAX_KEYS) {
      throw new MetadataBudgetError(orgId, Object.keys(optional), final.size);
    }
    await send(optional);
  }

  /**
   * Copy the two legacy org maps onto their members, and return the deletions to send.
   *
   * Only entries a member does not already hold are copied: the member's own record has
   * always won on read (`listSeatAssignments`, `readGrant`), so copying one over it would
   * change an answer. A failed member write leaves the org key in place — nothing is
   * deleted that was not first copied.
   */
  private async migrateLegacyKeys(
    orgId: string,
    current: Record<string, string>,
  ): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    const parse = <T>(raw: string | undefined): T | null => {
      try {
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        return null;
      }
    };

    const seats = parse<Record<string, string>>(current[LEGACY_SEATS_KEY]);
    if (current[LEGACY_SEATS_KEY] !== undefined) {
      try {
        for (const [memberId, seat] of Object.entries(seats ?? {})) {
          const md = await this.getUserMetadata(memberId);
          const mine = parse<Record<string, string>>(md[MEMBER_SEATS_KEY]) ?? {};
          if (mine[orgId] !== undefined) continue;
          mine[orgId] = seat;
          await this.setUserMetadata(memberId, { [MEMBER_SEATS_KEY]: JSON.stringify(mine) });
        }
        out[LEGACY_SEATS_KEY] = null;
      } catch (e) {
        console.error(`[billing] could not migrate ${LEGACY_SEATS_KEY} for ${orgId}; kept`, e);
      }
    }

    const grants = parse<Record<string, Record<string, number>>>(current[LEGACY_GRANTS_KEY]);
    if (current[LEGACY_GRANTS_KEY] !== undefined) {
      try {
        for (const [memberId, byCycle] of Object.entries(grants ?? {})) {
          const md = await this.getUserMetadata(memberId);
          const mine = parse<Record<string, Record<string, number>>>(md[MEMBER_GRANTS_KEY]) ?? {};
          const own = { ...(mine[orgId] ?? {}) };
          let changed = false;
          for (const [cycle, credits] of Object.entries(byCycle ?? {})) {
            if (own[cycle] != null) continue;
            own[cycle] = credits;
            changed = true;
          }
          if (!changed) continue;
          mine[orgId] = own;
          await this.setUserMetadata(memberId, { [MEMBER_GRANTS_KEY]: JSON.stringify(mine) });
        }
        out[LEGACY_GRANTS_KEY] = null;
      } catch (e) {
        console.error(`[billing] could not migrate ${LEGACY_GRANTS_KEY} for ${orgId}; kept`, e);
      }
    }
    return out;
  }

  /**
   * A member's own metadata — the same 10-key/600-char budget, but per user.
   *
   * This is where a per-MEMBER record belongs. Packed into an org value instead,
   * a per-member map hits a ceiling of about twelve members (measured), and the
   * overflow fails the whole org metadata write rather than just that record.
   * See the note at the top of `topup.ts`.
   */
  async getUserMetadata(userId: string): Promise<Record<string, string>> {
    const user = await this.workos.userManagement.getUser(userId);
    return (user.metadata as Record<string, string>) ?? {};
  }

  /** Merge a patch into a member's metadata (null/"" deletes the key). Read-then-
   *  write for the same reason `setOrgMetadata` does it: the update replaces. */
  async setUserMetadata(userId: string, patch: Record<string, string | null>): Promise<void> {
    // Same server-side merge as org metadata (measured on the user endpoint
    // too): deletions must be SENT as nulls, never expressed by omission.
    const metadata: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(patch)) metadata[k] = v === null || v === "" ? null : v;
    await this.workos.userManagement.updateUser({
      userId,
      metadata: metadata as unknown as Record<string, string>,
    });
  }

  /**
   * Admin/owner check via the user's role in the org.
   *
   * The slug comes from `ADMIN_ROLE_SLUG` rather than being spelled here, because
   * `ensureWorkOSRoles` provisions that role and the doctor checks it — three copies
   * of the string is how a check comes to disagree with what it checks. If the role
   * does not exist in the environment, no membership can carry it, so this returns
   * false and `enforceAdmin` 403s every human.
   */
  /**
   * Delete the WorkOS organization.
   *
   * Only ever call this through `closeWorkspace`, which stops the billing FIRST: the org holds
   * `stripeCustomerId`, so deleting it destroys the only mapping from a live subscription back
   * to anything, and the charge keeps recurring with nothing to attribute it to.
   */
  async deleteOrg(orgId: string): Promise<void> {
    await this.workos.organizations.deleteOrganization(orgId);
  }

  async getOrgName(orgId: string): Promise<string | null> {
    return (await this.workos.organizations.getOrganization(await this.wid(orgId))).name ?? null;
  }

  /**
   * Rename the organization.
   *
   * WorkOS's update REPLACES the object, so the name has to be sent with whatever else must
   * survive — the same trap `setSubscription` documents for metadata. Only `name` is passed
   * here, which is exactly why a Pattern B app renames through its mirror (`renameOrg` there
   * keeps the local row and the org in step) rather than calling this directly.
   */
  async renameOrg(orgId: string, name: string): Promise<void> {
    await this.workos.organizations.updateOrganization({
      organization: await this.wid(orgId),
      name,
    });
  }

  async isAdmin(orgId: string, userId: string): Promise<boolean> {
    const r = await this.workos.userManagement.listOrganizationMemberships({
      organizationId: await this.wid(orgId),
      userId,
      statuses: ["active"],
    });
    return r.data.some((m) => m.role?.slug === ADMIN_ROLE_SLUG);
  }
}

/** Seat counts off a metadata value. Junk reads as null (→ member-count fallback)
 *  rather than as an empty map, which would size a pool at zero. */
function parseSeatCounts(raw: string | undefined): Record<string, number> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}
