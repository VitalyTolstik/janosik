import type { InvokeArgs } from "@tauri-apps/api/core";

export type Invoke = <T>(cmd: string, args?: InvokeArgs) => Promise<T>;

/** Called only by the owner's toggle. The native host checks permission
 * before enabling private previews. The inbox always remains available. */
export async function setNotifications(invoke: Invoke, enabled: boolean) {
  try {
    await invoke("desktop_action", {
      action: { type: "notifications", enabled },
    });
    return true;
  } catch {
    return false;
  }
}
