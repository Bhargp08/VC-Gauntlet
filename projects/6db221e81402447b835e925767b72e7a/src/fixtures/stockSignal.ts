// INVENTED FIXTURE DATA. StockSignal is not a real company, and every person, pharmacy, number,
// and quote below is made up for tests. Import this only from *.test.ts files.
import type { IdeaBrief } from "../brief";

export const stockSignalBrief: IdeaBrief = {
  idea: "StockSignal predicts prescription stockouts at independent pharmacies.",
  problem:
    "Independent pharmacies run out of high-demand prescriptions several times a month, which sends patients to chain competitors and costs refill revenue, because reorders are based on a pharmacist's guess.",
  targetCustomer: "Owner-pharmacists at independent retail pharmacies.",
  solution:
    "StockSignal reads dispensing history from the pharmacy system, forecasts which drugs will run out within the next week, and drafts a wholesaler reorder for the pharmacist to approve.",
  businessModel: "$199 per month per pharmacy location.",
  traction:
    "Two pharmacies are piloting for free; one pilot pharmacy reports two stockouts in the last month, down from five the month before.",
  founderEvidence:
    "The founder is a former pharmacy technician and has read-only dispensing exports from both pilot pharmacies.",
};
