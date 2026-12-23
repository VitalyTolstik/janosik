import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type {
  DirectiveDescriptor,
  DirectiveEditorProps,
} from "@mdxeditor/editor";
import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/Toast";
import { openDesktopVideo } from "@/desktop/attachments";
import { useI18n } from "@/i18n";
import { localTransport } from "@/utils/transport-readiness";

import {
  attachmentIdFromUrl,
  attachmentImagePreviewHandler,
  attachmentPosterPreviewHandler,
} from "@/utils/embedAttachments";

/**
 * Embedded media directives (TASK-48): `::video{src="…"}` and `::audio{src="…"}`
 * — pasted media files embed as real players instead of download links.
 * Directives are the MDXEditor extension point for non-image blocks (the
 * image plugin hard-renders `<img>`); `mdast-util-directive` round-trips the
 * syntax through every edit, and the blob is resolved through the same
 * authenticated preview cache as embedded images.
 *
 * Note: registering the directives plugin makes stray `:::name` container
 * syntax parse as directives — without a descriptor those nodes are skipped
 * on import. This app's markdown never contains container directives, and
 * the video/audio descriptors cover everything the paste flow produces.
 */

/**
 * Whether media URLs belong to the signed-in app. The anonymous share rewrites
 * attachment URLs to its token URLs and must render them directly: the
 * authenticated preview resolver would otherwise call the session attachment
 * client from a page that has no session.
 */
const AuthenticatedMediaContext = createContext(true);

export function MediaDirectiveProvider({
  authenticated,
  children,
}: {
  authenticated: boolean;
  children: ReactNode;
}) {
  return (
    <AuthenticatedMediaContext.Provider value={authenticated}>
      {children}
    </AuthenticatedMediaContext.Provider>
  );
}

function MediaDirectivePlayer({
  mdastNode,
  kind,
}: {
  mdastNode: { attributes?: Record<string, unknown> | null };
  kind: "video" | "audio";
}) {
  const authenticated = useContext(AuthenticatedMediaContext);
  const src =
    typeof mdastNode.attributes?.src === "string"
      ? mdastNode.attributes.src
      : "";
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(null);
  const [poster, setPoster] = useState<string | null>(null);

  useEffect(() => {
    if (!authenticated || !src) return;
    let alive = true;
    void attachmentImagePreviewHandler(src)
      .then((resolved) => {
        if (alive) setResolvedUrl(resolved);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [src, authenticated]);

  useEffect(() => {
    if (!authenticated || !src || kind !== "video") return;
    let alive = true;
    let created: string | null = null;
    // TASK-70: the poster frame, if the server generated one.
    void attachmentPosterPreviewHandler(src)
      .then((resolved) => {
        if (!alive || resolved === null) return;
        created = resolved;
        setPoster(resolved);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (created !== null) URL.revokeObjectURL(created);
    };
  }, [src, kind, authenticated]);

  // Read-only public viewers render the rewritten URL directly; signed-in
  // viewers wait for the authenticated blob object URL above.
  const url = authenticated ? resolvedUrl : src || null;

  if (url === null) {
    return (
      <div
        className="janosik-md-media-placeholder"
        data-testid={`${kind}-directive-loading`}
      />
    );
  }
  if (kind === "video") {
    return (
      <video
        className="janosik-md-video"
        controls
        preload="metadata"
        src={url}
        poster={poster ?? undefined}
      />
    );
  }
  return (
    <audio className="janosik-md-audio" controls preload="metadata" src={url} />
  );
}

function DesktopVideo({ src }: { src: unknown }) {
  const { t } = useI18n();
  const toast = useToast();
  const id = typeof src === "string" ? attachmentIdFromUrl(src) : null;
  if (!id) return <span>{t("card.attachments.previewDeleted")}</span>;
  return (
    <Button
      type="button"
      variant="outline"
      contentEditable={false}
      onClick={() =>
        void openDesktopVideo(id).catch(() =>
          toast.error(t("desktop.openVideoError")),
        )
      }
    >
      <Play aria-hidden />
      {t("desktop.openVideo")}
    </Button>
  );
}

function VideoDirectiveEditor(props: DirectiveEditorProps) {
  if (localTransport)
    return <DesktopVideo src={props.mdastNode.attributes?.src} />;
  return <MediaDirectivePlayer mdastNode={props.mdastNode} kind="video" />;
}

function AudioDirectiveEditor(props: DirectiveEditorProps) {
  return <MediaDirectivePlayer mdastNode={props.mdastNode} kind="audio" />;
}

/** `::video{src="/api/v1/attachments/<id>/content"}` */
export const videoDirectiveDescriptor: DirectiveDescriptor = {
  name: "video",
  testNode: (node) => node.name === "video",
  attributes: ["src"],
  hasChildren: false,
  type: "leafDirective",
  Editor: VideoDirectiveEditor,
};

/** `::audio{src="/api/v1/attachments/<id>/content"}` */
export const audioDirectiveDescriptor: DirectiveDescriptor = {
  name: "audio",
  testNode: (node) => node.name === "audio",
  attributes: ["src"],
  hasChildren: false,
  type: "leafDirective",
  Editor: AudioDirectiveEditor,
};
