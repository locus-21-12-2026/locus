// Versioned labels are independent of the search results. Topic codes belong
// only to the scripted embedder, never to the relevance calculation.
export const version = "travel-v1";
export const queries = [
  ["When am I travelling abroad?", 1, ["flight"]],
  ["Singapore Friday", 1, ["flight", "hotel"]],
  ["東京 駅", 2, ["tokyo"]],
  ["Café: réservation!", 3, ["cafe"]],
  ["ZX-4829", 4, ["parcel"]],
  ["collect my shipment", 4, ["parcel", "locker"]],
];

export function quality(labels, relevant) {
  const discount = i => 1 / Math.log2(i + 2);
  const gains = labels.map(label => Number(relevant.includes(label)));
  const recall = gains.reduce((a, b) => a + b, 0) / relevant.length;
  const dcg = gains.reduce((sum, gain, i) => sum + gain * discount(i), 0);
  return { recall, ndcg: dcg / relevant.reduce((sum, _, i) => sum + discount(i), 0) };
}

// Reviewed travel-v1 rankings in query order. Equal-norm signs preserve
// neighbor ordering across all three formats, including boundary ties.
const parcel = "parcel locker tokyo note18 note26";
const flight = "flight note18 note26 note34 note42";
const vector16 = [flight, flight, "tokyo note13 note21 note29 note37", "cafe flight note16 note24 note32", parcel, parcel];
const trip = "flight hotel advice parcel locker";
const delivery = "parcel locker flight hotel advice";
const vector32 = [trip, trip, "tokyo flight hotel advice note12", "cafe note15 note23 note31 note39", delivery, delivery];
export const rankings = {
  "fts-0": ["advice", "hotel flight domestic", "tokyo", "cafe", "parcel note4829 similar", "locker"],
  "vector-16": vector16,
  "hybrid-16": [...vector16.slice(0, 5), "locker parcel tokyo note18 note26"],
  "vector-32": vector32,
  "hybrid-32": ["advice flight hotel parcel locker", ...vector32.slice(1, 5), "locker parcel flight hotel advice"],
};
