import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

// endEbayListing against a mocked fetch boundary: which eBay call ends which
// kind of listing, and that nothing is ever published again. No request in
// this file reaches eBay; an unexpected URL fails the test.
process.env.EBAY_USER_ACCESS_TOKEN ||= "test-user-token";
const { endEbayListing, ALREADY_ENDED_PATTERN } = await import("../src/services/ebay.js");

const realFetch = globalThis.fetch;
let calls = [];
let responder = null;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function xml(body, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "text/xml" } });
}

before(() => {
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input);
    const call = {
      url,
      method: init.method || "GET",
      callName: init.headers?.["X-EBAY-API-CALL-NAME"] || null,
      body: typeof init.body === "string" ? init.body : null,
    };
    calls.push(call);
    const response = responder(call);
    if (!response) throw new Error(`Unexpected request in test: ${call.method} ${url}`);
    return response;
  };
});

after(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  calls = [];
  responder = () => null;
});

const LISTING = "236888893729";

test("an Inventory-API listing is ended by withdrawing its offer, and is not republished", async () => {
  responder = (call) => {
    if (call.method === "GET" && call.url.includes("/sell/inventory/v1/offer?")) {
      return json({
        offers: [
          { offerId: "111", listing: { listingId: "999999999999" } },
          { offerId: "222", listing: { listingId: LISTING } },
        ],
      });
    }
    if (call.method === "POST" && call.url.endsWith("/sell/inventory/v1/offer/222/withdraw")) return json({});
    return null;
  };
  const result = await endEbayListing({ listingId: LISTING, sku: "batch_0017-card_0079" });
  assert.deepEqual(result, { listingId: LISTING, via: "rest", offerId: "222", alreadyEnded: false });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes("sku=batch_0017-card_0079"));
  assert.ok(!calls.some((call) => /publish/.test(call.url)));
  assert.ok(!calls.some((call) => call.callName));
});

test("a listing with no matching offer is ended through Trading EndFixedPriceItem", async () => {
  responder = (call) => {
    if (call.method === "GET" && call.url.includes("/sell/inventory/v1/offer?")) return json({ offers: [] });
    if (call.callName === "EndFixedPriceItem") {
      return xml("<EndFixedPriceItemResponse><Ack>Success</Ack></EndFixedPriceItemResponse>");
    }
    return null;
  };
  const result = await endEbayListing({ listingId: LISTING, sku: "00131" });
  assert.deepEqual(result, { listingId: LISTING, via: "trading", offerId: null, alreadyEnded: false });
  const end = calls.find((call) => call.callName === "EndFixedPriceItem");
  assert.ok(end.body.includes(`<ItemID>${LISTING}</ItemID>`));
  assert.ok(end.body.includes("<EndingReason>NotAvailable</EndingReason>"));
  assert.ok(!calls.some((call) => call.callName === "RelistFixedPriceItem"));
});

test("without a SKU it goes straight to Trading and never looks up offers", async () => {
  responder = (call) =>
    call.callName === "EndFixedPriceItem"
      ? xml("<EndFixedPriceItemResponse><Ack>Success</Ack></EndFixedPriceItemResponse>")
      : null;
  const result = await endEbayListing({ listingId: LISTING });
  assert.equal(result.via, "trading");
  assert.equal(calls.length, 1);
});

test("dryRun reports the path and sends nothing that changes the listing", async () => {
  responder = (call) =>
    call.method === "GET" && call.url.includes("/sell/inventory/v1/offer?")
      ? json({ offers: [{ offerId: "222", listing: { listingId: LISTING } }] })
      : null;
  const result = await endEbayListing({ listingId: LISTING, sku: "x", dryRun: true });
  assert.deepEqual(result, { listingId: LISTING, via: "rest", offerId: "222", alreadyEnded: false, dryRun: true });
  assert.deepEqual(calls.map((call) => call.method), ["GET"]);
});

test("a listing eBay says is already closed counts as ended; any other failure is thrown", async () => {
  responder = (call) =>
    call.callName === "EndFixedPriceItem"
      ? xml(
          "<EndFixedPriceItemResponse><Ack>Failure</Ack><Errors><ShortMessage>The auction has already been closed.</ShortMessage><ErrorCode>1047</ErrorCode></Errors></EndFixedPriceItemResponse>",
        )
      : null;
  const closed = await endEbayListing({ listingId: LISTING });
  assert.equal(closed.alreadyEnded, true);

  responder = (call) =>
    call.callName === "EndFixedPriceItem"
      ? xml(
          "<EndFixedPriceItemResponse><Ack>Failure</Ack><Errors><LongMessage>Inventory-based listing management is not currently supported by this tool.</LongMessage></Errors></EndFixedPriceItemResponse>",
        )
      : null;
  await assert.rejects(() => endEbayListing({ listingId: LISTING }), /Inventory-based listing management/);

  assert.ok(ALREADY_ENDED_PATTERN.test("The auction has already been closed."));
  assert.ok(!ALREADY_ENDED_PATTERN.test("This listing is not available for this operation."));
});

test("rejects anything that is not a numeric listing ID before calling eBay", async () => {
  await assert.rejects(() => endEbayListing({ listingId: "abc" }), /numeric eBay listing ID/);
  await assert.rejects(() => endEbayListing({ listingId: "" }), /numeric eBay listing ID/);
  await assert.rejects(() => endEbayListing({ listingId: "123; DROP" }), /numeric eBay listing ID/);
  assert.equal(calls.length, 0);
});
