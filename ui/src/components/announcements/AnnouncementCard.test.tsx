import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AnnouncementCard } from "./AnnouncementCard";

function renderCard(linkUrl: string | null) {
  return render(
    <AnnouncementCard
      level="info"
      title="Release notes"
      body="What changed"
      linkUrl={linkUrl}
      ctaLabel="View details"
      ctaTestId="announcement-cta"
    />,
  );
}

describe("AnnouncementCard CTA URL safety", () => {
  it("renders an absolute http(s) link", () => {
    renderCard(" https://example.com/releases/1.17 ");
    expect(screen.getByTestId("announcement-cta")).toHaveAttribute(
      "href",
      "https://example.com/releases/1.17",
    );
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "//evil.example/path",
    "/relative/path",
    "example.com/no-scheme",
    "ftp://example.com/file",
  ])("does not render the CTA for %s", (linkUrl) => {
    renderCard(linkUrl);
    expect(screen.queryByTestId("announcement-cta")).toBeNull();
  });
});
