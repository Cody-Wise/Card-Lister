import test from "node:test";
import assert from "node:assert/strict";
import { isCardSold, isPublishedOffer, normalizeState } from "../src/lib/state-normalize.js";
import { applySoldElsewhere } from "../src/services/crosslist.js";

const LISTING = "236888893729";
const RELISTED = "236999990001";
const url = (id) => `https://www.ebay.com/itm/${id}`;

function soldCard(overrides = {}) {
  return {
    id: "card_1",
    status: "sold",
    publishState: "sold",
    listingId: LISTING,
    listingUrl: url(LISTING),
    soldAt: "2026-11-23T10:00:00.000Z",
    soldListingId: LISTING,
    ...overrides,
  };
}

test("a sold card with a listing URL stays sold", () => {
  const state = {
    cardItems: [soldCard()],
    offers: [{ id: "off_1", cardItemId: "card_1", status: "sold", publishState: "sold", listingUrl: url(LISTING) }],
  };
  normalizeState(state);
  assert.equal(state.cardItems[0].status, "sold");
  assert.equal(state.cardItems[0].publishState, "sold");
  // Applying the rule again changes nothing.
  const once = JSON.stringify(state);
  normalizeState(state);
  assert.equal(JSON.stringify(state), once);
});

test("a half-set sold flag is completed, not undone", () => {
  const state = { cardItems: [soldCard({ status: "sold", publishState: "published" })], offers: [] };
  normalizeState(state);
  assert.equal(state.cardItems[0].status, "sold");
  assert.equal(state.cardItems[0].publishState, "sold");
});

test("older data: a card put back to listed after a sale of its current listing is sold again", () => {
  const state = { cardItems: [soldCard({ status: "listed", publishState: "published" })], offers: [] };
  normalizeState(state);
  assert.equal(state.cardItems[0].status, "sold");
  assert.equal(state.cardItems[0].publishState, "sold");
});

test("the listing ID in the URL is used when the card has no listingId", () => {
  const card = soldCard({ status: "listed", publishState: "published", listingId: null });
  card.listingUrl = `https://www.ebay.com/itm/Some-Title-/${LISTING}?hash=x`;
  const state = { cardItems: [card], offers: [] };
  normalizeState(state);
  assert.equal(card.status, "sold");
});

test("a card relisted under a new listing ID is listed, even with the old sale still on it", () => {
  // Flag cleared by the relist route.
  const relisted = soldCard({ status: "listed", publishState: "published", listingId: RELISTED, listingUrl: url(RELISTED) });
  // Flag put back by a sales sync that matched the old order by SKU.
  const reflagged = soldCard({ id: "card_2", listingId: RELISTED, listingUrl: url(RELISTED) });
  const state = { cardItems: [relisted, reflagged], offers: [] };
  normalizeState(state);
  for (const card of state.cardItems) {
    assert.equal(card.status, "listed", card.id);
    assert.equal(card.publishState, "published", card.id);
    assert.equal(card.soldListingId, LISTING, "sale history is kept");
  }
});

test("the sold flag is trusted when a listing ID is unknown", () => {
  assert.equal(isCardSold(soldCard({ soldListingId: null })), true);
  assert.equal(isCardSold(soldCard({ listingId: null, listingUrl: null })), true);
  assert.equal(isCardSold({ status: "sold" }), true);
  assert.equal(isCardSold({ status: "listed", listingUrl: url(LISTING) }), false);
  assert.equal(isCardSold(null), false);
});

test("a sold offer does not make its card listed", () => {
  const soldOffer = { id: "off_1", cardItemId: "card_1", status: "sold", publishState: "sold", listingUrl: url(LISTING) };
  assert.equal(isPublishedOffer(soldOffer), false);
  assert.equal(isPublishedOffer({ status: "PUBLISHED", listingUrl: url(LISTING) }), true);
  assert.equal(isPublishedOffer({ status: "draft" }), false);

  const state = { cardItems: [{ id: "card_1", status: "priced", publishState: "draft" }], offers: [soldOffer] };
  normalizeState(state);
  assert.equal(state.cardItems[0].status, "priced");
  assert.equal(state.cardItems[0].listingUrl, undefined);
});

test("cards that are not sold keep the existing rules", () => {
  const state = {
    cardItems: [
      { id: "live", status: "priced", publishState: "draft", listingUrl: url(LISTING) },
      { id: "via_offer", status: "priced", publishState: "draft" },
      { id: "draft", status: "needs_review", publishState: "draft" },
      { id: "grading", status: "sent_to_grading" },
    ],
    offers: [
      {
        id: "off_1",
        cardItemId: "via_offer",
        status: "published",
        listingId: RELISTED,
        listingUrl: url(RELISTED),
        publishedAt: "2026-10-01T00:00:00.000Z",
      },
    ],
  };
  normalizeState(state);
  const byId = Object.fromEntries(state.cardItems.map((card) => [card.id, card]));
  assert.equal(byId.live.status, "listed");
  assert.equal(byId.live.publishState, "published");
  assert.equal(byId.via_offer.status, "listed");
  assert.equal(byId.via_offer.listingId, RELISTED);
  assert.equal(byId.via_offer.listingUrl, url(RELISTED));
  assert.equal(byId.via_offer.publishedAt, "2026-10-01T00:00:00.000Z");
  assert.equal(byId.draft.status, "needs_review");
  assert.equal(byId.grading.status, "sent_to_grading");
});

test("a listing ended as sold elsewhere stays sold through a save", () => {
  const state = {
    cardItems: [{ id: "card_1", status: "listed", publishState: "published", listingId: LISTING, listingUrl: url(LISTING) }],
    offers: [{ id: "off_1", cardItemId: "card_1", status: "PUBLISHED", listingId: LISTING, listingUrl: url(LISTING) }],
  };
  applySoldElsewhere(state, { listingId: LISTING, soldPrice: 20, soldAt: "2026-12-03T23:59:00.000Z" });
  normalizeState(state);
  assert.equal(state.cardItems[0].status, "sold");
  assert.equal(state.cardItems[0].publishState, "sold");
  assert.equal(state.cardItems[0].soldVia, "facebook_marketplace");
  assert.equal(state.offers[0].status, "sold");
});

test("empty and partial states do not throw", () => {
  assert.deepEqual(normalizeState({}), {});
  assert.deepEqual(normalizeState({ cardItems: [], offers: [] }), { cardItems: [], offers: [] });
});
