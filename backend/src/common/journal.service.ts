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

@Injectable()
export class JournalService
  extends JournalTransport
  implements OnApplicationShutdown
{
  private readonly browser = new JournalTransport(
    journalEndpoint(env.JANOSIK_JOURNAL_URL),
    "browser",
  );

  constructor() {
    super(journalEndpoint(env.JANOSIK_JOURNAL_URL), "api");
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

  async updateRetention(
    segmentMiB: unknown,
    expectedSegmentMiB: unknown,
  ): Promise<{ ok: true }> {
    if (
      ![segmentMiB, expectedSegmentMiB].every(
        (size) =>
          typeof size === "number" &&
          Number.isInteger(size) &&
          size >= 100 &&
          size <= 1000 &&
          size % 100 === 0,
      )
    )
      throw new BadRequestException("Invalid journal retention");
    const endpoint = journalEndpoint(env.JANOSIK_JOURNAL_URL);
    if (!endpoint) throw new ServiceUnavailableException("Journal unavailable");
    let response: Response;
    try {
      response = await fetch(new URL("/retention", endpoint), {
        method: "PUT",
        body: JSON.stringify({ segmentMiB, expectedSegmentMiB }),
        headers: { "Content-Type": "application/json" },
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
