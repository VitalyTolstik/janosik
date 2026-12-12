import { BadRequestException } from "@nestjs/common";
import { nextOwnPage, ownPagePosition } from "./agent-journal-cursor";

it("returns opaque, connection- and lookup-specific page positions", () => {
  const owner = "a".repeat(64),
    code = "lookup";
  const first = nextOwnPage(owner, code, "7:4321");
  const again = nextOwnPage(owner, code, "7:4321");
  expect(first).not.toEqual(again);
  expect(first).toHaveLength(
    nextOwnPage(owner, code, "1234567890:1234567890").length,
  );
  expect(ownPagePosition(owner, code, first)).toBe("7:4321");
  expect(ownPagePosition(owner, code, undefined)).toBeUndefined();
  expect(() => ownPagePosition("b".repeat(64), code, first)).toThrow(
    BadRequestException,
  );
  expect(() => ownPagePosition(owner, "another", first)).toThrow(
    BadRequestException,
  );
  for (const invalid of [
    "7:4321",
    {},
    [first],
    first + "A",
    (first[0] === "A" ? "B" : "A") + first.slice(1),
  ])
    expect(() => ownPagePosition(owner, code, invalid)).toThrow(
      BadRequestException,
    );
});
