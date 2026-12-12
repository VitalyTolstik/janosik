import {
  Injectable,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  type OnApplicationShutdown,
} from "@nestjs/common";
import {
  journalEndpoint,
  JournalTransport,
  type JournalPage,
  type JournalEntry,
  type OwnJournalResult,
} from "@janosik/shared";
import { env } from "@/config/env";
import { journalCredentials } from "./journal-credentials";

const writeHeaders = journalCredentials("WRITE");
const readHeaders = journalCredentials("READ");
const manageHeaders = journalCredentials("MANAGE");

@Injectable()
export class JournalService
  extends JournalTransport
  implements OnApplicationShutdown
{
  private readonly browser = new JournalTransport(
    journalEndpoint(env.JANOSIK_JOURNAL_URL),
    "browser",
    writeHeaders,
  );

  constructor() {
    super(journalEndpoint(env.JANOSIK_JOURNAL_URL), "api", writeHeaders);
  }

  async onApplicationShutdown(): Promise<void> {
    this.push({
      event: "runtime.api",
      level: "info",
      code: "api_stopped",
      release: process.env.GIT_COMMIT,
      runId: process.env.JANOSIK_BOOT_ID,
    });
    await Promise.all([this.flush(), this.browser.flush()]);
  }

  recordBrowser(entry: Omit<JournalEntry, "source">): void {
    this.browser.push(entry);
  }

  recordBrowserLoss(lossId: string, dropped: number): Promise<boolean> {
    return this.writeBrowserRecord({
      event: "journal.dropped",
      level: "warn",
      lossId,
      dropped,
    });
  }

  async writeBrowserRecord(
    entry: Omit<JournalEntry, "source">,
  ): Promise<boolean> {
    const endpoint = journalEndpoint(env.JANOSIK_JOURNAL_URL);
    if (!endpoint) return false;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(await writeHeaders()),
        },
        body: JSON.stringify([{ ...entry, source: "browser" }]),
        signal: AbortSignal.timeout(1500),
        redirect: "error",
      });
      const result = response.ok
        ? ((await response.json()) as { accepted?: number } | null)
        : null;
      await response.body?.cancel().catch(() => undefined);
      return result?.accepted === 1;
    } catch {
      return false;
    }
  }

  async updateRetention(
    segmentMiB: number,
    expectedSegmentMiB: number,
    operationId: string,
  ): Promise<{ ok: true }> {
    const endpoint = journalEndpoint(env.JANOSIK_JOURNAL_URL);
    if (!endpoint) throw new ServiceUnavailableException("Journal unavailable");
    let response: Response;
    try {
      response = await fetch(new URL("/retention", endpoint), {
        method: "PUT",
        body: JSON.stringify({ segmentMiB, expectedSegmentMiB, operationId }),
        headers: {
          "Content-Type": "application/json",
          ...(await manageHeaders()),
        },
        signal: AbortSignal.timeout(2000),
        redirect: "error",
      });
    } catch {
      throw new ServiceUnavailableException("Journal unavailable");
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { ok: true };
    if (response.status === 409)
      throw new ConflictException("Journal retention changed");
    throw new ServiceUnavailableException("Journal unavailable");
  }

  list(query: Record<string, unknown>): Promise<JournalPage> {
    return this.fetchPage(query);
  }

  listOwn(requestId: string, owner: string): Promise<OwnJournalResult> {
    return this.fetchPage({ requestId }, owner);
  }

  private async fetchPage<T>(
    query: Record<string, unknown>,
    owner?: string,
  ): Promise<T> {
    const url = journalEndpoint(env.JANOSIK_JOURNAL_URL);
    if (!url) throw new ServiceUnavailableException("Journal unavailable");
    for (const name of [
      "requestId",
      "match",
      "source",
      "level",
      "since",
      "until",
      "cursor",
    ]) {
      const value = query[name];
      if (value === undefined) continue;
      if (typeof value !== "string" || value.length > 128) {
        throw new BadRequestException("Invalid journal query");
      }
      url.searchParams.set(name, value);
    }
    if (owner !== undefined) url.searchParams.set("owner", owner);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: await readHeaders(),
        signal: AbortSignal.timeout(2000),
        redirect: "error",
      });
    } catch {
      throw new ServiceUnavailableException("Journal unavailable");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 400)
        throw new BadRequestException("Invalid journal query");
      throw new ServiceUnavailableException("Journal unavailable");
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new ServiceUnavailableException("Journal unavailable");
    }
  }
}
