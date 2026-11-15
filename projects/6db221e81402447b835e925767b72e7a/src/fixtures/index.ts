// INVENTED FIXTURE DATA. These test briefs describe made-up companies, never real ones.
// Import this only from *.test.ts files; nothing in the production build may import it.
import type { IdeaBrief } from "../brief";
import { dentFillAiBrief } from "./dentFillAi";
import { stockSignalBrief } from "./stockSignal";
import { syllabusSyncBrief } from "./syllabusSync";
import { vetRecapBrief } from "./vetRecap";

export const TEST_BRIEFS: Record<"DentFill AI" | "SyllabusSync" | "StockSignal" | "VetRecap", IdeaBrief> = {
  "DentFill AI": dentFillAiBrief,
  SyllabusSync: syllabusSyncBrief,
  StockSignal: stockSignalBrief,
  VetRecap: vetRecapBrief,
};
