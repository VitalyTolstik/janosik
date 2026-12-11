/**
 * Local error boundary for the lazy saved-views menu (TASK-177.20).
 *
 * A rejected `savedviews` chunk is a secondary-feature failure: the board and
 * its filter must keep working. Letting the rejection bubble to the app-level
 * boundary would offer the destructive "erase local data" recovery for a
 * missing menu, so this boundary swallows it and keeps the reserved slot.
 */
import type { ComponentProps } from "react";
import { ChunkBoundary } from "@/components/ChunkBoundary";

export function SavedViewsMenuBoundary(
  props: ComponentProps<typeof ChunkBoundary>,
) {
  return (
    <ChunkBoundary
      {...props}
      logContext="[saved-views] lazy menu failed to load"
    />
  );
}
