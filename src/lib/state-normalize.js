// Status rules applied to the whole state on every read and write (see
// store.js). Kept free of imports so the rules can be tested on their own.

function isFlaggedSold(record) {
  return record?.status === "sold" || record?.publishState === "sold";
}

function listingIdOf(record) {
  if (record?.listingId) return String(record.listingId);
  const match = /\/itm\/(?:[^/?#]+\/)?(\d+)/i.exec(String(record?.listingUrl || ""));
  return match ? match[1] : "";
}

export function isPublishedOffer(offer) {
  if (!offer) return false;
  if (isFlaggedSold(offer)) return false;
  return (
    offer.status === "published" ||
    offer.status === "active" ||
    offer.status === "listed" ||
    Boolean(offer.listingUrl)
  );
}

// A card is sold when a sale is recorded against it (the sold flag, or a
// soldAt left by a sale) and that sale is of the listing the card points at
// now. A sale of an earlier listing does not count: a card relisted under a
// new listing ID is for sale again, even while the old order is still in the
// sales sync's window. When either listing ID is unknown the flag is trusted.
//
// The soldAt half also repairs older data: until this rule existed every sold
// card with a listingUrl was put back to "listed" on the next write, leaving
// soldAt and soldListingId as the only trace of the sale.
export function isCardSold(card) {
  if (!card) return false;
  if (!isFlaggedSold(card) && !card.soldAt) return false;
  const soldListingId = card.soldListingId ? String(card.soldListingId) : "";
  const currentListingId = listingIdOf(card);
  if (soldListingId && currentListingId && soldListingId !== currentListingId) return false;
  return true;
}

export function normalizeState(state) {
  const offersByCardId = new Map();
  for (const offer of state.offers || []) {
    if (!offer?.cardItemId) continue;
    const bucket = offersByCardId.get(offer.cardItemId) || [];
    bucket.push(offer);
    offersByCardId.set(offer.cardItemId, bucket);
  }

  for (const cardItem of state.cardItems || []) {
    // Sold wins over listed: a sold card keeps its listingUrl, so without
    // this check the rule below would call it listed again.
    if (isCardSold(cardItem)) {
      cardItem.status = "sold";
      cardItem.publishState = "sold";
      continue;
    }

    const offers = offersByCardId.get(cardItem?.id) || [];
    const publishedOffer = offers.find(isPublishedOffer) || null;
    const staleSoldFlag = isFlaggedSold(cardItem);
    const isPublished =
      staleSoldFlag ||
      cardItem?.publishState === "published" ||
      cardItem?.status === "listed" ||
      Boolean(cardItem?.listingUrl) ||
      Boolean(publishedOffer);

    if (!isPublished) continue;

    cardItem.status = "listed";
    cardItem.publishState = "published";
    if (!cardItem.listingId && publishedOffer?.listingId) {
      cardItem.listingId = publishedOffer.listingId;
    }
    if (!cardItem.listingUrl && publishedOffer?.listingUrl) {
      cardItem.listingUrl = publishedOffer.listingUrl;
    }
    if (!cardItem.publishedAt && publishedOffer?.publishedAt) {
      cardItem.publishedAt = publishedOffer.publishedAt;
    }
  }

  return state;
}
