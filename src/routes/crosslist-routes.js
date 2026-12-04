// Feed for the Facebook Marketplace helper (a Chrome extension that shows the
// store's eBay listings beside Marketplace's "create listing" form so each
// field can be copied across).
//
//   GET  /api/crosslist/listings[?refresh=1]     every active listing, one row each
//   GET  /api/crosslist/listings/:listingId      one listing in full (GetItem)
//   POST /api/crosslist/listings/:listingId/end  end it on eBay: it sold elsewhere
//   POST /api/crosslist/listings/:listingId/price  set one listing's price
//   POST /api/crosslist/discount                 cut the price of chosen listings by a percentage
//   GET  /api/crosslist/discount/status          progress of the running or last discount
//
// The listing GETs are read-only. The three POSTs write to eBay: one ends a
// live listing and records the sale on the matching offer and card in the
// store; one sets a single listing's price; the last lowers the prices of a
// selection (a preview unless the request says dryRun: false).
import { sendJson, readJson } from "../lib/http.js";
import { withState, withStateReadOnly, createAuditEvent, nowIso } from "../lib/store.js";
import { fetchEbayItemXml, endEbayListing, updateEbayListingPrice } from "../services/ebay.js";
import {
  parseTradingItemDetails,
  applySoldElsewhere,
  planSelectionDiscount,
  planPriceChange,
} from "../services/crosslist.js";
import { loadActiveListingRows, removeListingFromSnapshot, patchSnapshotPrices } from "./non-card-routes.js";

// One GetItem call per listing somebody actually opens. Details change rarely
// (a price edit is the usual case, and the list endpoint carries the live
// price), so hold them for a few hours.
const DETAIL_TTL_MS = Math.max(
  60 * 1000,
  (Number.parseInt(process.env.CROSSLIST_DETAIL_CACHE_MINUTES || "360", 10) || 360) * 60 * 1000,
);
const DETAIL_CACHE_MAX = 500;
const detailCache = new Map(); // listingId -> { fetchedAt, detail }
const detailInFlight = new Map(); // listingId -> Promise
const endInFlight = new Set(); // listingIds being ended right now
const priceInFlight = new Set(); // listingIds whose price is being set right now

async function loadListingDetail(listingId, { force = false } = {}) {
  const hit = detailCache.get(listingId);
  if (hit && !force && Date.now() - hit.fetchedAt < DETAIL_TTL_MS) {
    return { detail: hit.detail, fetchedAt: hit.fetchedAt, cached: true };
  }
  if (detailInFlight.has(listingId)) return detailInFlight.get(listingId);

  const pending = (async () => {
    const xml = await fetchEbayItemXml(listingId);
    const detail = parseTradingItemDetails(xml);
    if (!detail) throw new Error("eBay returned no item for that listing ID");
    const fetchedAt = Date.now();
    detailCache.delete(listingId);
    detailCache.set(listingId, { fetchedAt, detail });
    while (detailCache.size > DETAIL_CACHE_MAX) {
      detailCache.delete(detailCache.keys().next().value);
    }
    return { detail, fetchedAt, cached: false };
  })().finally(() => detailInFlight.delete(listingId));
  detailInFlight.set(listingId, pending);
  return pending;
}

async function endListing(listingId, body) {
  // Never act on a client-supplied id alone: it has to be one of this
  // account's own active listings as the server last saw them, and the SKU
  // used to find its offer comes from that row, not from the request.
  const snapshot = await loadActiveListingRows();
  const row = snapshot.listings.find((entry) => entry.listingId === listingId);
  if (!row) {
    return {
      status: 404,
      body: { error: "That listing is not among the active eBay listings. Refresh the list and try again." },
    };
  }
  if (row.format === "AUCTION") {
    return { status: 400, body: { error: "Auctions cannot be ended from here. End it on eBay." } };
  }
  if (endInFlight.has(listingId)) {
    return { status: 409, body: { error: "This listing is already being ended." } };
  }
  if (priceInFlight.has(listingId)) {
    return { status: 409, body: { error: "This listing's price is being changed. Try again in a moment." } };
  }

  endInFlight.add(listingId);
  try {
    // The eBay call happens before the state lock (no network I/O while
    // holding it).
    const result = await endEbayListing({ listingId, sku: row.sku });
    removeListingFromSnapshot(listingId);
    detailCache.delete(listingId);

    const soldAt = nowIso();
    const channel = "facebook_marketplace";
    let recorded = { cardIds: [], offerIds: [] };
    let recordError = null;
    try {
      recorded = await withState(async (state) => {
        const touched = applySoldElsewhere(state, { listingId, soldPrice: body?.soldPrice, soldAt, channel });
        createAuditEvent(state, "listing", listingId, "ended_sold_elsewhere", {
          channel,
          via: result.via,
          alreadyEnded: result.alreadyEnded,
          title: row.title,
          sku: row.sku,
          ebayPrice: row.currentPrice,
          soldPrice: body?.soldPrice ?? null,
          cardIds: touched.cardIds,
          offerIds: touched.offerIds,
        });
        return touched;
      });
    } catch (error) {
      // The listing is ended on eBay either way; say so rather than report a
      // failure that would invite a second attempt.
      recordError = error.message;
      console.warn("Ended listing", listingId, "but could not record it in the store:", error.message);
    }

    return {
      status: 200,
      body: {
        ended: true,
        listingId,
        via: result.via,
        alreadyEnded: result.alreadyEnded,
        offersMarkedSold: recorded.offerIds.length,
        cardsRecorded: recorded.cardIds.length,
        recordError,
      },
    };
  } finally {
    endInFlight.delete(listingId);
  }
}

// ---------- percentage discount on a selection ----------

const MAX_DISCOUNT_SELECTION = 1000;
const DISCOUNT_CONCURRENCY = 5; // same as the lister's own bulk repricer

// The one discount run in flight (or the last one finished), polled by the
// panel: applying answers 202 at once and works in the background, because a
// few hundred price revisions take minutes.
let discountRun = { running: false, runId: null };

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

// Save prices that eBay has accepted into the store: the card and offer for
// each listing, and one audit event per change. `changes` is
// [{ listingId, oldPrice, newPrice }].
function recordPriceChanges(state, changes, eventType, extra = {}) {
  const cardByListingId = new Map();
  for (const card of state.cardItems || []) {
    if (card?.listingId) cardByListingId.set(String(card.listingId), card);
  }
  const offerByListingId = new Map();
  for (const offer of state.offers || []) {
    if (offer?.listingId) offerByListingId.set(String(offer.listingId), offer);
  }
  for (const change of changes) {
    const card = cardByListingId.get(change.listingId);
    if (card) {
      card.recommendedPrice = change.newPrice;
      // Same re-anchor as every other manual price change in this app: a
      // person set this price, so the scheduled repricer's band starts
      // from it instead of pulling back toward the old baseline.
      card.repriceBaselinePrice = null;
      card.updatedAt = nowIso();
    }
    const offer = offerByListingId.get(change.listingId);
    if (offer) {
      offer.price = change.newPrice;
      offer.updatedAt = nowIso();
    }
    createAuditEvent(state, "offer", change.listingId, eventType, {
      oldPrice: change.oldPrice,
      newPrice: change.newPrice,
      ...extra,
    });
  }
}

// ---------- one listing's price ----------

async function setListingPrice(listingId, body) {
  // As with ending: the id must be one of this account's active listings as
  // the server sees them, and the SKU and old price come from that row. The
  // new price is the only value taken from the request.
  const snapshot = await loadActiveListingRows();
  const row = snapshot.listings.find((entry) => entry.listingId === listingId);
  if (!row) {
    return {
      status: 404,
      body: { error: "That listing is not among the active eBay listings. Refresh the list and try again." },
    };
  }
  if (discountRun.running) {
    return { status: 409, body: { error: "A discount is running. Wait for it to finish, then try again." } };
  }
  if (priceInFlight.has(listingId) || endInFlight.has(listingId)) {
    return { status: 409, body: { error: "This listing is already being changed. Try again in a moment." } };
  }

  // Hold the slot before the next await so two requests cannot both run.
  priceInFlight.add(listingId);
  try {
    const minBound = await withStateReadOnly(async (state) => {
      const card = (state.cardItems || []).find((entry) => String(entry?.listingId || "") === listingId);
      return Number(card?.repriceMinPrice) > 0 ? Number(card.repriceMinPrice) : null;
    });
    let change;
    try {
      change = planPriceChange({ ...row, minBound }, body?.price);
    } catch (error) {
      throw badRequest(error.message);
    }

    // The eBay call happens before the state lock (no network I/O while
    // holding it).
    await updateEbayListingPrice({
      listingId,
      sku: row.sku,
      format: "FIXED_PRICE",
      price: change.newPrice,
    });
    patchSnapshotPrices([change]);
    detailCache.delete(listingId);

    let recordError = null;
    try {
      await withState(async (state) => {
        recordPriceChanges(state, [change], "price_updated", {
          listingId,
          sku: row.sku,
          price: change.newPrice,
          source: "crosslist",
        });
      });
    } catch (error) {
      // eBay has the new price either way; say so rather than report a
      // failure that would invite a second attempt.
      recordError = error.message;
      console.warn("Changed the price of", listingId, "but could not record it in the store:", error.message);
    }

    return {
      status: 200,
      body: { updated: true, listingId, oldPrice: change.oldPrice, newPrice: change.newPrice, recordError },
    };
  } finally {
    priceInFlight.delete(listingId);
  }
}

// Build the plan from the server's own view of the listings. Only ids that are
// this account's active listings are priced; the percentage is the only number
// taken from the request. `fresh` asks eBay for current prices first.
async function buildDiscountPlan(body, { fresh = false } = {}) {
  const requested = Array.isArray(body?.listingIds) ? body.listingIds : [];
  const ids = [...new Set(requested.map((id) => String(id ?? "").trim()).filter((id) => /^\d{9,15}$/.test(id)))];
  if (!ids.length) throw badRequest("Choose at least one listing to discount.");
  if (ids.length > MAX_DISCOUNT_SELECTION) {
    throw badRequest(`At most ${MAX_DISCOUNT_SELECTION} listings can be discounted in one run.`);
  }

  const snapshot = await loadActiveListingRows({ force: fresh });
  const rowById = new Map(snapshot.listings.map((row) => [row.listingId, row]));
  const minByListingId = await withStateReadOnly(async (state) => {
    const map = new Map();
    for (const card of Array.isArray(state.cardItems) ? state.cardItems : []) {
      if (card?.listingId && Number(card.repriceMinPrice) > 0) {
        map.set(String(card.listingId), Number(card.repriceMinPrice));
      }
    }
    return map;
  });

  const rows = [];
  const notActive = [];
  for (const id of ids) {
    const row = rowById.get(id);
    if (!row) notActive.push({ listingId: id, sku: null, title: "", reason: "not_active" });
    else rows.push({ ...row, minBound: minByListingId.get(id) ?? null });
  }

  let plan;
  try {
    plan = planSelectionDiscount(rows, { percent: body?.percent });
  } catch (error) {
    throw badRequest(error.message);
  }
  plan.skipped.push(...notActive);
  return plan;
}

async function runDiscount(run, plan) {
  const queue = [...plan.changes];
  const succeeded = [];
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(DISCOUNT_CONCURRENCY, queue.length)) }, async () => {
      while (queue.length) {
        const change = queue.shift();
        try {
          await updateEbayListingPrice({
            listingId: change.listingId,
            sku: change.sku,
            format: "FIXED_PRICE",
            price: change.newPrice,
          });
          succeeded.push(change);
          run.succeeded += 1;
          run.results.push({ ...change, status: "updated" });
        } catch (error) {
          run.failed += 1;
          run.results.push({ ...change, status: "failed", error: String(error?.message || error).slice(0, 200) });
        }
      }
    }),
  );

  patchSnapshotPrices(succeeded);
  for (const change of succeeded) detailCache.delete(change.listingId);

  try {
    await withState(async (state) => {
      recordPriceChanges(state, succeeded, "selection_discount", { percent: plan.percent });
      createAuditEvent(state, "offer", "bulk", "selection_discount_run", {
        percent: plan.percent,
        requested: plan.changes.length,
        succeeded: run.succeeded,
        failed: run.failed,
      });
    });
  } catch (error) {
    run.recordError = error.message;
    console.warn("[crosslist-discount] prices changed on eBay but the store was not updated:", error.message);
  }
  console.log(`[crosslist-discount] ${run.succeeded}/${plan.changes.length} lowered by ${plan.percent}% (${run.failed} failed)`);
}

async function handleDiscount(body) {
  // A preview unless the request says otherwise.
  if (body?.dryRun !== false) {
    const plan = await buildDiscountPlan(body);
    return { status: 200, body: { dryRun: true, ...plan } };
  }
  if (discountRun.running) {
    return { status: 409, body: { error: "A discount is already running. Wait for it to finish." } };
  }
  // Hold the slot before the first await so two requests cannot both start.
  const run = {
    running: true,
    runId: `disc_${Date.now().toString(36)}`,
    startedAt: nowIso(),
    finishedAt: null,
    percent: null,
    total: 0,
    succeeded: 0,
    failed: 0,
    skipped: [],
    results: [],
    recordError: null,
  };
  discountRun = run;
  let plan;
  try {
    // Recomputed here from current eBay prices: an apply never trusts the
    // numbers a preview showed a while ago.
    plan = await buildDiscountPlan(body, { fresh: true });
  } catch (error) {
    run.running = false;
    run.finishedAt = nowIso();
    run.error = error.message;
    throw error;
  }
  run.percent = plan.percent;
  run.total = plan.changes.length;
  run.skipped = plan.skipped;
  if (!plan.changes.length) {
    run.running = false;
    run.finishedAt = nowIso();
    return { status: 200, body: { runId: run.runId, total: 0, skipped: plan.skipped } };
  }
  runDiscount(run, plan)
    .catch((error) => {
      run.error = error.message;
      console.error("[crosslist-discount] run failed:", error.message);
    })
    .finally(() => {
      run.running = false;
      run.finishedAt = nowIso();
    });
  return { status: 202, body: { runId: run.runId, total: run.total, skipped: plan.skipped } };
}

export async function handleCrosslistApiRoutes(req, res, { pathname, url }) {
  if (req.method === "GET" && pathname === "/api/crosslist/discount/status") {
    sendJson(res, 200, discountRun);
    return true;
  }

  if (req.method === "POST" && pathname === "/api/crosslist/discount") {
    try {
      const outcome = await handleDiscount(await readJson(req));
      sendJson(res, outcome.status, outcome.body);
    } catch (error) {
      sendJson(res, error.statusCode || 502, { error: error.message });
    }
    return true;
  }

  if (req.method === "GET" && pathname === "/api/crosslist/listings") {
    try {
      const force = url?.searchParams?.get("refresh") === "1";
      const snapshot = await loadActiveListingRows({ force });
      sendJson(res, 200, {
        listings: snapshot.listings,
        totalActive: snapshot.totalActive,
        fetchedAt: new Date(snapshot.fetchedAt).toISOString(),
        cached: snapshot.cached,
      });
    } catch (error) {
      sendJson(res, 502, { error: error.message });
    }
    return true;
  }

  const detailMatch = /^\/api\/crosslist\/listings\/(\d{9,15})$/.exec(pathname);
  if (req.method === "GET" && detailMatch) {
    try {
      const force = url?.searchParams?.get("refresh") === "1";
      const result = await loadListingDetail(detailMatch[1], { force });
      sendJson(res, 200, {
        listing: result.detail,
        fetchedAt: new Date(result.fetchedAt).toISOString(),
        cached: result.cached,
      });
    } catch (error) {
      sendJson(res, 502, { error: error.message });
    }
    return true;
  }

  const priceMatch = /^\/api\/crosslist\/listings\/(\d{9,15})\/price$/.exec(pathname);
  if (req.method === "POST" && priceMatch) {
    try {
      const body = await readJson(req);
      const outcome = await setListingPrice(priceMatch[1], body);
      sendJson(res, outcome.status, outcome.body);
    } catch (error) {
      sendJson(res, error.statusCode || 502, { error: error.message });
    }
    return true;
  }

  const endMatch = /^\/api\/crosslist\/listings\/(\d{9,15})\/end$/.exec(pathname);
  if (req.method === "POST" && endMatch) {
    try {
      const body = await readJson(req);
      const outcome = await endListing(endMatch[1], body);
      sendJson(res, outcome.status, outcome.body);
    } catch (error) {
      sendJson(res, error.statusCode || 502, { error: error.message });
    }
    return true;
  }

  return false;
}
