import "reflect-metadata";
import { createRuntime } from "./runtime";
import { bootstrapFailures } from "@/common/journal-runtime";
import { JournalService } from "@/common/journal.service";

const started = Date.now();
void createRuntime({ mode: "standalone" }).catch(async (error: unknown) => {
  // DI and the DB-backed history can both be unavailable at this point.
  const journal = new JournalService();
  for (const entry of bootstrapFailures(error, started)) {
    console.error(JSON.stringify(entry));
    journal.push(entry);
  }
  await journal.flush().catch(() => undefined);
  process.exit(1);
});
