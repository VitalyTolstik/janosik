import type { ActivityStore } from "@/store/board-live";
import { createId } from "@/utils/id";
import { localTransport } from "@/utils/transport-readiness";

// Only suffixes emitted by media::display_name are valid in a save dialog.
const allowedSuffix =
  /\.(?:png|jpe?g|webp|bmp|gif|avif|heic|mp4|mov|webm|mp3|m4a|ogg|wav|txt|md|log|csv|tsv|json|pdf|rtf|zip|gz|7z|tar|docx?|xlsx?|pptx?)$/u;
const fallback = "attachment.bin";

/** Never use a Markdown label, imported DTO name or path as a download name. */
export function desktopDownloadName(disposition: string | null): string {
  const encoded = /^attachment;\s*filename\*=UTF-8''([a-z0-9._~%-]+)$/iu.exec(
    disposition ?? "",
  )?.[1];
  if (!encoded) return fallback;
  try {
    const name = decodeURIComponent(encoded);
    if (
      name.length > 200 ||
      /^[. ]/u.test(name) ||
      /[\p{Cc}\p{Bidi_Control}<>:"/\\|?*]/u.test(name) ||
      /^(?:con|nul|prn|aux|clock\$|conin\$|conout\$|(?:com|lpt)\p{N}) *\./iu.test(
        name,
      ) ||
      !allowedSuffix.test(name)
    )
      return fallback;
    return name;
  } catch {
    return fallback;
  }
}

/** The native command resolves the file and checks its owner and MIME again. */
export async function openDesktopVideo(attachmentId: string): Promise<void> {
  if (
    import.meta.env.MODE !== "desktop" ||
    !localTransport?.isReady() ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(attachmentId)
  ) {
    throw new Error("Unavailable video");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke<void>("open_video", { attachmentId });
}

/** Until the local activity stream is available, refresh confirmed writes. */
export function notifyAttachmentChange(
  activity: ActivityStore,
  boardId: string,
  cardId: string,
  kind: "attachment_added" | "attachment_deleted" | "attachment_updated",
) {
  if (!localTransport) return;
  activity.publish({
    type: "activity",
    id: createId(),
    boardId,
    cardId,
    kind,
    at: Date.now(),
  });
}
