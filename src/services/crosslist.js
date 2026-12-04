// Cross-listing helpers: turn one eBay listing (a Trading API GetItem response)
// into the plain fields another marketplace's listing form wants. Used by the
// Facebook Marketplace helper extension through src/routes/crosslist-routes.js.
//
// Deliberately dependency-free (it does not import ebay.js) so it can be unit
// tested without eBay credentials or the store.

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  bull: "*",
  middot: "*",
  trade: "(TM)",
  reg: "(R)",
  copy: "(C)",
  deg: " degrees",
  frac12: "1/2",
  frac14: "1/4",
  frac34: "3/4",
  times: "x",
};

export function decodeEntities(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body) => {
    if (body[0] === "#") {
      const isHex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? match : named;
  });
}

function unwrapCdata(value) {
  const match = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(String(value ?? ""));
  return match ? { text: match[1], wasCdata: true } : { text: String(value ?? ""), wasCdata: false };
}

// XML text content: CDATA is literal, everything else is entity-escaped once.
function xmlText(raw) {
  const { text, wasCdata } = unwrapCdata(raw);
  return (wasCdata ? text : decodeEntities(text)).trim();
}

function tagRegex(tagName, flags) {
  return new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, flags);
}

function tagRaw(xml, tagName) {
  const match = String(xml || "").match(tagRegex(tagName, "i"));
  return match ? match[1] : null;
}

function tagValue(xml, tagName) {
  const raw = tagRaw(xml, tagName);
  return raw === null ? null : xmlText(raw);
}

function tagValues(xml, tagName) {
  return [...String(xml || "").matchAll(tagRegex(tagName, "gi"))].map((match) => xmlText(match[1]));
}

function removeBlocks(xml, tagNames) {
  let out = String(xml || "");
  for (const tagName of tagNames) {
    out = out.replace(new RegExp(`<${tagName}(?:\\s[^>]*)?>[\\s\\S]*?</${tagName}>`, "gi"), "");
  }
  return out;
}

// eBay descriptions are HTML (often a full template with styles and tables).
// Marketplace description boxes are plain text, so keep the words and the
// line structure and drop everything else.
export function htmlToPlainText(html) {
  let text = String(html ?? "");
  if (!text.trim()) return "";
  text = text.replace(/\r\n?/g, "\n");
  // A description typed as plain text has real line breaks; in HTML the
  // source's line breaks are only formatting and the tags carry the structure.
  const isHtml = /<\/?[a-z][^>]*>/i.test(text);
  if (isHtml) text = text.replace(/\s*\n\s*/g, " ");
  text = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title|noscript|iframe|svg)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(td|th)\s*>/gi, " ")
    .replace(/<\/(p|div|section|article|h[1-6]|ul|ol|table|tr|blockquote)\s*>/gi, "\n\n")
    .replace(/<(p|div|section|article|h[1-6]|ul|ol|table|tr|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  text = decodeEntities(text)
    .replace(/[ ​‌‍﻿]/g, " ")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

// eBay serves the same picture at many sizes; the path's last segment picks
// one ("s-l500.jpg", "$_57.JPG"). Ask for the largest so the photo is worth
// re-uploading somewhere else.
export function upgradeEbayImageUrl(url) {
  const value = String(url || "").trim();
  if (!value) return null;
  const secure = value.replace(/^http:\/\//i, "https://");
  if (!/^https:\/\/i\.ebayimg\.com\//i.test(secure)) return secure;
  return secure
    .replace(/\/s-l\d+\.(jpe?g|png|webp)(\?.*)?$/i, "/s-l1600.$1")
    .replace(/\/\$_\d+\.(jpe?g|png)(\?.*)?$/i, "/$_57.$1");
}

// Facebook Marketplace offers four conditions. eBay's are far more varied, so
// this is a starting suggestion the lister can change, not a fact about the item.
export function suggestFacebookCondition({ conditionId = null, conditionName = "" } = {}) {
  const id = Number.parseInt(conditionId, 10);
  const name = String(conditionName || "").toLowerCase();
  if (id === 1000 || /^(brand )?new( with (tags|box))?$/.test(name)) return "New";
  if (id === 1500 || /new other|new without|open box/.test(name)) return "Used - Like New";
  // 2750 is "Graded" in the trading card categories and "Like New" elsewhere.
  if (id === 2750 || /like new|graded|excellent|certified|refurbished/.test(name)) {
    return /ungraded/.test(name) ? "Used - Good" : "Used - Like New";
  }
  if (id === 6000 || id === 7000 || /acceptable|for parts|not working|poor/.test(name)) {
    return "Used - Fair";
  }
  return "Used - Good";
}

function parsePrice(itemXml) {
  for (const tagName of ["CurrentPrice", "BuyItNowPrice", "StartPrice"]) {
    const match = String(itemXml || "").match(
      new RegExp(`<${tagName}\\b[^>]*currencyID="([^"]+)"[^>]*>([\\s\\S]*?)</${tagName}>`, "i"),
    );
    if (!match) continue;
    const value = Number.parseFloat(match[2]);
    if (Number.isFinite(value) && value > 0) return { value, currency: match[1] };
  }
  return { value: null, currency: null };
}

function toCount(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

// Parse a Trading API GetItem response into flat listing details.
export function parseTradingItemDetails(responseXml) {
  const itemXml = tagRaw(responseXml, "Item");
  if (!itemXml) return null;
  const listingId = tagValue(itemXml, "ItemID");
  if (!listingId) return null;

  // Several nested blocks reuse the tag names read below (a return policy has
  // its own <Description>, variations have their own pictures and prices), so
  // read the listing-level fields from a copy with those blocks removed.
  const topXml = removeBlocks(itemXml, [
    "ReturnPolicy",
    "Variations",
    "ShippingDetails",
    "Seller",
    "ProductListingDetails",
  ]);

  const descriptionRaw = tagRaw(topXml, "Description");
  const descriptionHtml = descriptionRaw === null ? "" : xmlText(descriptionRaw);

  const pictureXml = tagRaw(topXml, "PictureDetails") || "";
  const seen = new Set();
  const imageUrls = [];
  for (const url of [...tagValues(pictureXml, "PictureURL"), tagValue(pictureXml, "GalleryURL")]) {
    const upgraded = upgradeEbayImageUrl(url);
    if (!upgraded) continue;
    // The gallery image is one of the pictures at another size and sometimes on
    // another path shape (".../g/<id>/s-l140.jpg" vs ".../z/<id>/$_57.JPG");
    // compare by the picture id, the segment before the file name, so it is
    // not offered twice.
    const segments = upgraded.split("?")[0].split("/");
    const key = segments.length >= 2 ? segments[segments.length - 2] : upgraded;
    if (seen.has(key)) continue;
    seen.add(key);
    imageUrls.push(upgraded);
  }

  const specificsXml = tagRaw(topXml, "ItemSpecifics") || "";
  const specifics = [...specificsXml.matchAll(/<NameValueList>([\s\S]*?)<\/NameValueList>/gi)]
    .map(([, block]) => ({
      name: tagValue(block, "Name"),
      values: tagValues(block, "Value").filter(Boolean),
    }))
    .filter((entry) => entry.name && entry.values.length);

  const price = parsePrice(topXml);
  const conditionId = tagValue(topXml, "ConditionID");
  const conditionName = tagValue(topXml, "ConditionDisplayName");
  const quantity = toCount(tagValue(topXml, "Quantity"));
  const quantitySold = toCount(tagValue(tagRaw(topXml, "SellingStatus") || "", "QuantitySold"));

  return {
    listingId,
    title: tagValue(topXml, "Title"),
    sku: tagValue(topXml, "SKU"),
    listingUrl:
      tagValue(tagRaw(topXml, "ListingDetails") || "", "ViewItemURL") ||
      `https://www.ebay.com/itm/${listingId}`,
    listedAt: tagValue(tagRaw(topXml, "ListingDetails") || "", "StartTime"),
    price: price.value,
    currency: price.currency,
    quantityAvailable:
      quantity === null ? null : Math.max(0, quantity - (quantitySold === null ? 0 : quantitySold)),
    categoryId: tagValue(tagRaw(topXml, "PrimaryCategory") || "", "CategoryID"),
    categoryName: tagValue(tagRaw(topXml, "PrimaryCategory") || "", "CategoryName"),
    conditionId,
    conditionName,
    conditionDescription: tagValue(topXml, "ConditionDescription"),
    facebookCondition: suggestFacebookCondition({ conditionId, conditionName }),
    descriptionText: htmlToPlainText(descriptionHtml),
    imageUrls,
    specifics,
  };
}

function listingIdFromUrl(url) {
  const match = /\/itm\/(?:[^/?#]*\/)?(\d{9,15})(?:[/?#]|$)/.exec(String(url || ""));
  return match ? match[1] : null;
}

function toCents(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.round((number + Number.EPSILON) * 100) / 100;
}

// Record in the card store that a listing was ended on eBay because the item
// sold somewhere else. Sets the same "sold" fields an eBay sale sets, plus
// `soldVia` to say it was not an eBay order. Matches by listing ID only (the
// card's own, or the one in its listing URL): SKUs are not unique enough to
// mark something sold on. Mutates `state`; returns what it touched.
//
// soldListingId is what keeps the card sold across saves: the store's
// normalizeState() treats a card as sold while the recorded sale is of the
// listing the card still points at (src/lib/state-normalize.js). Relisting
// gives the card a new listing ID and makes it "listed" again.
export function applySoldElsewhere(state, { listingId, soldPrice = null, soldAt, channel = "facebook_marketplace" } = {}) {
  const id = String(listingId || "").trim();
  const result = { cardIds: [], offerIds: [] };
  if (!id || !state) return result;
  const price = toCents(soldPrice);
  const matches = (record) =>
    String(record?.listingId || "") === id || listingIdFromUrl(record?.listingUrl) === id;

  for (const card of Array.isArray(state.cardItems) ? state.cardItems : []) {
    if (!matches(card)) continue;
    card.status = "sold";
    card.publishState = "sold";
    card.soldAt = soldAt;
    card.soldAmount = price;
    card.soldPrice = price;
    card.soldQuantity = 1;
    card.soldOrderId = null;
    card.soldListingId = id;
    card.soldVia = channel;
    card.updatedAt = soldAt;
    result.cardIds.push(card.id);
  }
  for (const offer of Array.isArray(state.offers) ? state.offers : []) {
    if (!matches(offer)) continue;
    offer.status = "sold";
    offer.publishState = "sold";
    offer.soldAt = soldAt;
    offer.soldAmount = price;
    offer.soldPrice = price;
    offer.soldQuantity = 1;
    offer.soldVia = channel;
    offer.updatedAt = soldAt;
    result.offerIds.push(offer.id);
  }
  return result;
}

// Largest cut one run may make, and eBay's fixed-price floor. Both match the
// rails on the lister's own bulk repricer (planBulkAgeReprice in app.js).
export const MAX_DISCOUNT_PERCENT = 50;
export const EBAY_MIN_FIXED_PRICE = 0.99;

function roundCents(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

// Plan a percentage price cut for a hand-picked set of listings. Pure: returns
// the exact change for every row and a reason for every row left alone, and
// touches nothing. Rows: { listingId, sku, title, format, currentPrice,
// minBound } where minBound is the card's own repriceMinPrice, if it has one.
//   - A cut that would land under the card's minimum stops at the minimum.
//   - A cut that would land under eBay's $0.99 floor is skipped, not clamped,
//     so a run never quietly turns into "everything is 99 cents".
//   - Auctions and rows without a usable price are skipped.
export function planSelectionDiscount(rows = [], { percent } = {}) {
  const pct = Number(percent);
  if (!(Number.isFinite(pct) && pct > 0 && pct <= MAX_DISCOUNT_PERCENT)) {
    throw new Error(`Discount must be more than 0 and at most ${MAX_DISCOUNT_PERCENT} percent`);
  }
  const factor = 1 - pct / 100;
  const changes = [];
  const skipped = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const base = { listingId: String(row?.listingId || ""), sku: row?.sku || null, title: row?.title || "" };
    if (String(row?.format || "").toUpperCase() === "AUCTION") {
      skipped.push({ ...base, reason: "auction" });
      continue;
    }
    const oldPrice = Number(row?.currentPrice);
    if (!(Number.isFinite(oldPrice) && oldPrice > 0)) {
      skipped.push({ ...base, reason: "no_price" });
      continue;
    }
    const minBound = Number(row?.minBound);
    const hasMin = Number.isFinite(minBound) && minBound > 0;
    const cut = roundCents(oldPrice * factor);
    const newPrice = hasMin ? Math.max(roundCents(minBound), cut) : cut;
    const oldRounded = roundCents(oldPrice);
    if (newPrice < EBAY_MIN_FIXED_PRICE) {
      skipped.push({ ...base, oldPrice: oldRounded, reason: "below_ebay_minimum" });
      continue;
    }
    if (newPrice >= oldRounded) {
      skipped.push({ ...base, oldPrice: oldRounded, reason: hasMin ? "at_card_minimum" : "unchanged" });
      continue;
    }
    changes.push({ ...base, oldPrice: oldRounded, newPrice, clamped: hasMin && newPrice > cut });
  }
  const sum = (key) => roundCents(changes.reduce((total, change) => total + change[key], 0));
  return { percent: pct, changes, skipped, totalOld: sum("oldPrice"), totalNew: sum("newPrice") };
}

// Highest price one hand-typed change may set: a guard against a slipped
// decimal point, not a business rule.
export const MAX_LISTING_PRICE = 100000;

// Check one hand-typed price for one listing. Pure: returns the exact change
// or throws with the reason, and touches nothing. `row` is the listing as the
// server sees it ({ listingId, sku, title, format, currentPrice, minBound });
// `price` is the only value taken from the request. Unlike the percentage
// discount this may raise a price as well as lower it.
export function planPriceChange(row, price) {
  if (String(row?.format || "").toUpperCase() === "AUCTION") {
    throw new Error("An auction's price cannot be changed from here.");
  }
  const typed = typeof price === "string" ? price.trim().replace(/^\$/, "") : price;
  const number = typeof typed === "number" || (typeof typed === "string" && typed !== "") ? Number(typed) : NaN;
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error("Enter a price in dollars, such as 12.50.");
  }
  const newPrice = roundCents(number);
  if (newPrice < EBAY_MIN_FIXED_PRICE) {
    throw new Error(`eBay's lowest fixed price is $${EBAY_MIN_FIXED_PRICE.toFixed(2)}.`);
  }
  if (newPrice > MAX_LISTING_PRICE) {
    throw new Error(`A price over $${MAX_LISTING_PRICE.toLocaleString("en-US")} cannot be set from here.`);
  }
  const minBound = Number(row?.minBound);
  if (Number.isFinite(minBound) && minBound > 0 && newPrice < roundCents(minBound)) {
    throw new Error(`That is under this card's minimum price in the lister ($${roundCents(minBound).toFixed(2)}).`);
  }
  const current = Number(row?.currentPrice);
  const oldPrice = Number.isFinite(current) && current > 0 ? roundCents(current) : null;
  if (oldPrice !== null && newPrice === oldPrice) {
    throw new Error("That is already the price on eBay.");
  }
  return {
    listingId: String(row?.listingId || ""),
    sku: row?.sku || null,
    title: row?.title || "",
    oldPrice,
    newPrice,
  };
}
