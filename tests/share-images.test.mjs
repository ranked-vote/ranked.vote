import { expect, test } from "bun:test";
import { cardCacheKey } from "../scripts/generate-share-images.mjs";

test("invalidates share images only when card data or the renderer changes", () => {
  const report = {
    info: { jurisdictionName: "Example", officeName: "Mayor", notes: "Original" },
    candidates: [{ name: "Candidate A" }],
    rounds: [{ allocations: [{ allocatee: 0, votes: 10 }], transfers: [] }],
    totalVotes: [{ candidate: 0, firstRoundVotes: 10, transferVotes: 0 }],
  };
  const original = cardCacheKey("renderer", report);

  expect(cardCacheKey("renderer", {
    ...report, info: { ...report.info, notes: "Corrected" },
  })).toBe(original);
  expect(cardCacheKey("renderer", {
    ...report, candidates: [{ name: "Candidate B" }],
  })).not.toBe(original);
  expect(cardCacheKey("renderer", {
    ...report, rounds: [{ allocations: [{ allocatee: 0, votes: 11 }], transfers: [] }],
  })).not.toBe(original);
  expect(cardCacheKey("new renderer", report)).not.toBe(original);
});
