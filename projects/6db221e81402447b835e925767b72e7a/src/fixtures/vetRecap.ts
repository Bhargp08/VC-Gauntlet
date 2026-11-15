// INVENTED FIXTURE DATA. VetRecap is not a real company, and every person, clinic, number,
// and quote below is made up for tests. Import this only from *.test.ts files.
import type { IdeaBrief } from "../brief";

export const vetRecapBrief: IdeaBrief = {
  idea: "VetRecap is an AI scribe that writes veterinary visit notes.",
  problem:
    "Small-animal veterinarians spend one to two hours after clinic writing medical records and client discharge summaries, which drives overtime and burnout.",
  targetCustomer: "Practice owners at independent small-animal veterinary clinics.",
  solution:
    "VetRecap records the exam-room conversation, drafts the SOAP note and a plain-language discharge summary, and the veterinarian edits and approves both before they enter the record.",
  businessModel: "$299 per month per veterinarian.",
  traction:
    "Five veterinarians at two clinics use it daily on a 60-day free pilot and report saving about 45 minutes a day.",
  founderEvidence:
    "The founder shared time logs the pilot veterinarians kept for two weeks before and after starting the pilot.",
};
