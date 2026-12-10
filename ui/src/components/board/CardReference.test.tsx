import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CardReference } from "@/components/board/CardReference";

describe("CardReference", () => {
  it.each([
    ["JC-153", "jc-153 · Show linked work", "Show linked work"],
    ["JC-153", "JC-153", ""],
    ["JC-153", "JC-1530 is another card", "JC-1530 is another card"],
    [undefined, "JC-153 appears in this title", "JC-153 appears in this title"],
  ])("separates the issue key %s from %s", (issueKey, title, displayTitle) => {
    const { getByTitle } = render(
      <CardReference issueKey={issueKey} title={title} />,
    );
    const reference = getByTitle(
      [issueKey, displayTitle].filter(Boolean).join(" · "),
    );
    expect(
      Array.from(reference.children, (element) => element.textContent),
    ).toEqual([issueKey, displayTitle].filter(Boolean));
  });
});
