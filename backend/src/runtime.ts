import type { DynamicModule, Type } from "@nestjs/common";
import type { WritePolicy } from "@janosik/sdk";

export type RuntimeHost =
  | { readonly mode: "standalone" }
  | {
      readonly mode: "extended";
      readonly extension: DynamicModule;
      /** Provider exported by the extension module. */
      readonly policy: Type<WritePolicy>;
      /** Complete registration by email before issuing an authenticated session. */
      readonly registration?: "email-first";
    };

export interface RunningServer {
  readonly url: string;
  close(): Promise<void>;
}

/** Importing the package must not load configuration, Nest modules or workers. */
export async function createRuntime(host: RuntimeHost): Promise<RunningServer> {
  const started = Date.now();
  if (host?.mode !== "standalone" && host?.mode !== "extended") {
    throw new Error("Choose standalone or extended runtime mode.");
  }
  if (host.mode === "extended" && (!host.extension?.module || !host.policy)) {
    throw new Error("Extended mode requires a policy module and provider.");
  }
  const { bootstrap } = await import("./bootstrap");
  return bootstrap(host, started);
}
