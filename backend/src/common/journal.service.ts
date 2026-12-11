import {
  Injectable,
  BadRequestException,
  ServiceUnavailableException,
  type OnApplicationShutdown,
} from "@nestjs/common";
import {
  journalEndpoint,
  JournalTransport,
  type JournalPage,
} from "@janosik/shared";
import { env } from "@/config/env";

@Injectable()
export class JournalService
  extends JournalTransport
  implements OnApplicationShutdown
{
  constructor() {
    super(journalEndpoint(env.JANOSIK_JOURNAL_URL), "api");
  }

  onApplicationShutdown(): Promise<void> {
    return this.flush();
  }

  async list(query: Record<string, unknown>): Promise<JournalPage> {
    const url = journalEndpoint(env.JANOSIK_JOURNAL_URL);
    if (!url) throw new ServiceUnavailableException("Journal unavailable");
    for (const name of ["requestId", "source", "level", "since", "cursor"]) {
      const value = query[name];
      if (value === undefined) continue;
      if (typeof value !== "string" || value.length > 128) {
        throw new BadRequestException("Invalid journal query");
      }
      url.searchParams.set(name, value);
    }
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
      return {
        ...((await response.json()) as JournalPage),
        transportDropped: this.dropped,
      };
    } catch {
      throw new ServiceUnavailableException("Journal unavailable");
    }
  }
}
