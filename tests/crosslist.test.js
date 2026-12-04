import test from "node:test";
import assert from "node:assert/strict";

import {
  decodeEntities,
  htmlToPlainText,
  upgradeEbayImageUrl,
  suggestFacebookCondition,
  parseTradingItemDetails,
} from "../src/services/crosslist.js";

test("decodeEntities handles named, decimal and hex entities and leaves unknown ones", () => {
  assert.equal(decodeEntities("Tom &amp; Jerry &lt;3"), "Tom & Jerry <3");
  assert.equal(decodeEntities("5&#39; 10&#x22;"), "5' 10\"");
  assert.equal(decodeEntities("&notathing; &#0;"), "&notathing; &#0;");
});

test("htmlToPlainText keeps words and line structure, drops markup and styles", () => {
  const html = `<html><head><style>p{color:red}</style></head><body>
    <h2>1986 Fleer   Michael Jordan</h2>
    <p>Card is in <b>great</b> shape.<br>Ships in a top loader.</p>
    <ul><li>Rookie</li><li>PSA&nbsp;8</li></ul>
    <script>alert(1)</script>
  </body></html>`;
  assert.equal(
    htmlToPlainText(html),
    "1986 Fleer Michael Jordan\n\nCard is in great shape.\nShips in a top loader.\n\n- Rookie\n- PSA 8",
  );
});

test("htmlToPlainText leaves a plain-text description's own line breaks alone", () => {
  assert.equal(
    htmlToPlainText("First paragraph.\r\n\r\nSecond paragraph,\nsame block.\n\n\n\nThird."),
    "First paragraph.\n\nSecond paragraph,\nsame block.\n\nThird.",
  );
  assert.equal(htmlToPlainText(""), "");
  assert.equal(htmlToPlainText(null), "");
});

test("upgradeEbayImageUrl asks for the largest rendition and forces https", () => {
  assert.equal(
    upgradeEbayImageUrl("http://i.ebayimg.com/images/g/abcAAOSw/s-l140.jpg"),
    "https://i.ebayimg.com/images/g/abcAAOSw/s-l1600.jpg",
  );
  assert.equal(
    upgradeEbayImageUrl("https://i.ebayimg.com/00/s/MTYwMFgxMjAw/z/abc/$_12.JPG?set_id=880000500F"),
    "https://i.ebayimg.com/00/s/MTYwMFgxMjAw/z/abc/$_57.JPG",
  );
  assert.equal(upgradeEbayImageUrl("https://example.com/a/s-l140.jpg"), "https://example.com/a/s-l140.jpg");
  assert.equal(upgradeEbayImageUrl(""), null);
});

test("suggestFacebookCondition maps eBay conditions onto Facebook's four", () => {
  assert.equal(suggestFacebookCondition({ conditionId: "1000", conditionName: "New" }), "New");
  assert.equal(suggestFacebookCondition({ conditionId: "1500", conditionName: "New other" }), "Used - Like New");
  assert.equal(suggestFacebookCondition({ conditionId: "2750", conditionName: "Graded" }), "Used - Like New");
  assert.equal(suggestFacebookCondition({ conditionId: "4000", conditionName: "Ungraded" }), "Used - Good");
  assert.equal(suggestFacebookCondition({ conditionId: "3000", conditionName: "Pre-owned" }), "Used - Good");
  assert.equal(suggestFacebookCondition({ conditionId: "7000", conditionName: "For parts" }), "Used - Fair");
  assert.equal(suggestFacebookCondition({}), "Used - Good");
});

const GET_ITEM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Ack>Success</Ack>
  <Item>
    <Description>&lt;p&gt;2018 Prizm Luka Doncic &amp;amp; friends.&lt;/p&gt;&lt;p&gt;Sharp corners.&lt;/p&gt;</Description>
    <ItemID>316001234567</ItemID>
    <ListingDetails>
      <StartTime>2026-08-01T17:20:11.000Z</StartTime>
      <ViewItemURL>https://www.ebay.com/itm/316001234567?hash=a&amp;category=261328</ViewItemURL>
    </ListingDetails>
    <PrimaryCategory>
      <CategoryID>261328</CategoryID>
      <CategoryName>Sports Mem, Cards &amp; Fan Shop:Sports Trading Cards:Trading Card Singles</CategoryName>
    </PrimaryCategory>
    <Quantity>3</Quantity>
    <Seller><UserID>someone</UserID><Description>seller blurb</Description></Seller>
    <SellingStatus>
      <CurrentPrice currencyID="USD">124.99</CurrentPrice>
      <QuantitySold>1</QuantitySold>
    </SellingStatus>
    <ShippingDetails><ShippingServiceOptions><ShippingServiceCost currencyID="USD">4.5</ShippingServiceCost></ShippingServiceOptions></ShippingDetails>
    <Title>2018 Panini Prizm Luka Doncic #280 Rookie RC</Title>
    <SKU>CARD-0042</SKU>
    <PictureDetails>
      <GalleryURL>https://i.ebayimg.com/images/g/frontAAA/s-l140.jpg</GalleryURL>
      <PictureURL>https://i.ebayimg.com/images/g/frontAAA/s-l500.jpg</PictureURL>
      <PictureURL>https://i.ebayimg.com/images/g/backBBB/s-l500.jpg</PictureURL>
    </PictureDetails>
    <ItemSpecifics>
      <NameValueList><Name>Player/Athlete</Name><Value>Luka Doncic</Value></NameValueList>
      <NameValueList><Name>Features</Name><Value>Rookie</Value><Value>Insert</Value></NameValueList>
      <NameValueList><Name>Empty</Name></NameValueList>
    </ItemSpecifics>
    <ReturnPolicy><Description>No returns, sorry.</Description></ReturnPolicy>
    <ConditionID>4000</ConditionID>
    <ConditionDisplayName>Ungraded</ConditionDisplayName>
  </Item>
</GetItemResponse>`;

test("parseTradingItemDetails flattens a GetItem response", () => {
  const detail = parseTradingItemDetails(GET_ITEM_XML);
  assert.equal(detail.listingId, "316001234567");
  assert.equal(detail.title, "2018 Panini Prizm Luka Doncic #280 Rookie RC");
  assert.equal(detail.sku, "CARD-0042");
  assert.equal(detail.listingUrl, "https://www.ebay.com/itm/316001234567?hash=a&category=261328");
  assert.equal(detail.listedAt, "2026-08-01T17:20:11.000Z");
  assert.equal(detail.price, 124.99);
  assert.equal(detail.currency, "USD");
  assert.equal(detail.quantityAvailable, 2);
  assert.equal(detail.categoryId, "261328");
  assert.equal(detail.conditionName, "Ungraded");
  assert.equal(detail.facebookCondition, "Used - Good");
  // The listing's own description, not the seller's or the return policy's.
  assert.equal(detail.descriptionText, "2018 Prizm Luka Doncic & friends.\n\nSharp corners.");
  // Gallery image is the first picture at another size, so it is not repeated.
  assert.deepEqual(detail.imageUrls, [
    "https://i.ebayimg.com/images/g/frontAAA/s-l1600.jpg",
    "https://i.ebayimg.com/images/g/backBBB/s-l1600.jpg",
  ]);
  assert.deepEqual(detail.specifics, [
    { name: "Player/Athlete", values: ["Luka Doncic"] },
    { name: "Features", values: ["Rookie", "Insert"] },
  ]);
});

test("parseTradingItemDetails reads a CDATA description and tolerates a missing item", () => {
  const xml = `<GetItemResponse><Item><ItemID>316009999999</ItemID>
    <Description><![CDATA[<div>Line one<br/>Line two &amp; three</div>]]></Description>
    <StartPrice currencyID="USD">20.0</StartPrice></Item></GetItemResponse>`;
  const detail = parseTradingItemDetails(xml);
  assert.equal(detail.descriptionText, "Line one\nLine two & three");
  assert.equal(detail.price, 20);
  assert.equal(detail.listingUrl, "https://www.ebay.com/itm/316009999999");
  assert.deepEqual(detail.imageUrls, []);
  assert.equal(parseTradingItemDetails("<GetItemResponse><Ack>Failure</Ack></GetItemResponse>"), null);
});

test("applySoldElsewhere marks only the card and offer for that listing", async () => {
  const { applySoldElsewhere } = await import("../src/services/crosslist.js");
  const state = {
    cardItems: [
      { id: "card_1", status: "listed", publishState: "published", listingId: "236888893729", sku: "A" },
      { id: "card_2", status: "listed", publishState: "published", listingId: null, listingUrl: "https://www.ebay.com/itm/Some-Title-/236888893729?hash=x", sku: "B" },
      { id: "card_3", status: "listed", publishState: "published", listingId: "236888834941", sku: "A" },
      { id: "card_4", status: "priced", listingId: null, listingUrl: null },
    ],
    offers: [
      { id: "off_1", status: "PUBLISHED", listingId: "236888893729", cardItemId: "card_1" },
      { id: "off_2", status: "PUBLISHED", listingId: "236888834941", cardItemId: "card_3" },
    ],
  };
  const soldAt = "2026-12-03T23:59:00.000Z";
  const touched = applySoldElsewhere(state, { listingId: "236888893729", soldPrice: "12.499", soldAt });
  assert.deepEqual(touched, { cardIds: ["card_1", "card_2"], offerIds: ["off_1"] });
  const [one, two, three, four] = state.cardItems;
  for (const card of [one, two]) {
    assert.equal(card.status, "sold");
    assert.equal(card.publishState, "sold");
    assert.equal(card.soldAt, soldAt);
    assert.equal(card.soldPrice, 12.5);
    assert.equal(card.soldVia, "facebook_marketplace");
    assert.equal(card.soldListingId, "236888893729");
    assert.equal(card.soldOrderId, null);
  }
  // Same SKU as card_1 but a different listing: untouched.
  assert.equal(three.status, "listed");
  assert.equal(three.soldVia, undefined);
  assert.equal(four.status, "priced");
  assert.equal(state.offers[0].status, "sold");
  assert.equal(state.offers[0].soldVia, "facebook_marketplace");
  assert.equal(state.offers[1].status, "PUBLISHED");
});

test("applySoldElsewhere leaves the price empty when none was given and tolerates odd input", async () => {
  const { applySoldElsewhere } = await import("../src/services/crosslist.js");
  const state = { cardItems: [{ id: "c", listingId: "236888893729" }], offers: [] };
  applySoldElsewhere(state, { listingId: "236888893729", soldPrice: "", soldAt: "x" });
  assert.equal(state.cardItems[0].soldPrice, null);
  assert.equal(state.cardItems[0].soldAmount, null);
  applySoldElsewhere(state, { listingId: "236888893729", soldPrice: "-5", soldAt: "x" });
  assert.equal(state.cardItems[0].soldPrice, null);
  assert.deepEqual(applySoldElsewhere(state, { listingId: "" }), { cardIds: [], offerIds: [] });
  assert.deepEqual(applySoldElsewhere(null, { listingId: "236888893729" }), { cardIds: [], offerIds: [] });
  assert.deepEqual(applySoldElsewhere({}, { listingId: "236888893729" }), { cardIds: [], offerIds: [] });
});

test("planSelectionDiscount cuts by the percentage and explains every row it leaves alone", async () => {
  const { planSelectionDiscount } = await import("../src/services/crosslist.js");
  const rows = [
    { listingId: "1", sku: "a", title: "Ten dollars", format: "FIXED_PRICE", currentPrice: 10 },
    { listingId: "2", title: "Odd cents", format: "FIXED_PRICE", currentPrice: 1.71 },
    { listingId: "3", title: "At the floor", format: "FIXED_PRICE", currentPrice: 0.99 },
    { listingId: "4", title: "Just above the floor", format: "FIXED_PRICE", currentPrice: 1.05 },
    { listingId: "5", title: "Has a minimum", format: "FIXED_PRICE", currentPrice: 20, minBound: 19 },
    { listingId: "6", title: "Already at its minimum", format: "FIXED_PRICE", currentPrice: 20, minBound: 20 },
    { listingId: "7", title: "Auction", format: "AUCTION", currentPrice: 30 },
    { listingId: "8", title: "No price", format: "FIXED_PRICE", currentPrice: null },
  ];
  const plan = planSelectionDiscount(rows, { percent: 10 });
  assert.deepEqual(
    plan.changes.map((c) => [c.listingId, c.oldPrice, c.newPrice, c.clamped]),
    [
      ["1", 10, 9, false],
      ["2", 1.71, 1.54, false],
      ["5", 20, 19, true],
    ],
  );
  assert.deepEqual(
    plan.skipped.map((s) => [s.listingId, s.reason]),
    [
      ["3", "below_ebay_minimum"],
      ["4", "below_ebay_minimum"],
      ["6", "at_card_minimum"],
      ["7", "auction"],
      ["8", "no_price"],
    ],
  );
  assert.equal(plan.totalOld, 31.71);
  assert.equal(plan.totalNew, 29.54);
  assert.equal(plan.percent, 10);
  // No row is ever raised, and none lands under eBay's floor.
  for (const change of plan.changes) {
    assert.ok(change.newPrice < change.oldPrice);
    assert.ok(change.newPrice >= 0.99);
  }
});

test("planSelectionDiscount refuses a zero, negative, oversized or non-numeric percentage", async () => {
  const { planSelectionDiscount } = await import("../src/services/crosslist.js");
  const rows = [{ listingId: "1", format: "FIXED_PRICE", currentPrice: 10 }];
  for (const percent of [0, -10, 50.01, 100, "abc", null, undefined, Infinity]) {
    assert.throws(() => planSelectionDiscount(rows, { percent }), /at most 50 percent/, `percent ${percent}`);
  }
  assert.equal(planSelectionDiscount(rows, { percent: 50 }).changes[0].newPrice, 5);
  assert.equal(planSelectionDiscount(rows, { percent: "12.5" }).changes[0].newPrice, 8.75);
  assert.deepEqual(planSelectionDiscount([], { percent: 10 }).changes, []);
  assert.deepEqual(planSelectionDiscount(null, { percent: 10 }).changes, []);
});

test("planPriceChange returns the exact change, up or down, rounded to cents", async () => {
  const { planPriceChange } = await import("../src/services/crosslist.js");
  const row = { listingId: 236888893729, sku: "CARD-1", title: "A card", format: "FIXED_PRICE", currentPrice: 12.5 };
  assert.deepEqual(planPriceChange(row, 9.99), {
    listingId: "236888893729",
    sku: "CARD-1",
    title: "A card",
    oldPrice: 12.5,
    newPrice: 9.99,
  });
  assert.equal(planPriceChange(row, 20).newPrice, 20, "a price may be raised");
  assert.equal(planPriceChange(row, "14.999").newPrice, 15);
  assert.equal(planPriceChange(row, " $7.5 ").newPrice, 7.5);
  assert.equal(planPriceChange(row, 0.99).newPrice, 0.99);
  // A listing with no known price can still be given one.
  assert.equal(planPriceChange({ ...row, currentPrice: null }, 5).oldPrice, null);
});

test("planPriceChange refuses a price that is missing, not a number, too low, too high or unchanged", async () => {
  const { planPriceChange } = await import("../src/services/crosslist.js");
  const row = { listingId: "1", format: "FIXED_PRICE", currentPrice: 12.5 };
  for (const price of [undefined, null, "", "  ", "abc", "12,50", NaN, Infinity, 0, -5, true, [10], { price: 10 }]) {
    assert.throws(() => planPriceChange(row, price), /Enter a price in dollars/, `price ${JSON.stringify(price)}`);
  }
  assert.throws(() => planPriceChange(row, 0.98), /lowest fixed price is \$0\.99/);
  assert.throws(() => planPriceChange(row, 0.5), /lowest fixed price/);
  assert.throws(() => planPriceChange(row, 100000.01), /cannot be set from here/);
  assert.equal(planPriceChange(row, 100000).newPrice, 100000);
  assert.throws(() => planPriceChange(row, 12.5), /already the price/);
  assert.throws(() => planPriceChange(row, "12.504"), /already the price/);
});

test("planPriceChange leaves auctions alone and respects a card's minimum price", async () => {
  const { planPriceChange } = await import("../src/services/crosslist.js");
  assert.throws(() => planPriceChange({ listingId: "1", format: "AUCTION", currentPrice: 10 }, 8), /auction/i);
  const row = { listingId: "1", format: "FIXED_PRICE", currentPrice: 10, minBound: 6 };
  assert.throws(() => planPriceChange(row, 5.99), /minimum price in the lister \(\$6\.00\)/);
  assert.equal(planPriceChange(row, 6).newPrice, 6);
  assert.equal(planPriceChange({ ...row, minBound: null }, 2).newPrice, 2);
  assert.equal(planPriceChange({ ...row, minBound: 0 }, 2).newPrice, 2);
});
