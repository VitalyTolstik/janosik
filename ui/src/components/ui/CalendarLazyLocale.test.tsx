import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { Calendar } from "./calendar-lazy";

it("resets a loaded Russian calendar locale when the language changes to English", async () => {
  const month = new Date(2027, 3, 1);
  const { rerender } = render(<Calendar defaultMonth={month} localeTag="ru" />);

  await act(() => vi.dynamicImportSettled());
  expect(
    screen.getByRole("grid", { name: /апрель 2027/i }),
  ).toBeInTheDocument();
  rerender(<Calendar defaultMonth={month} localeTag="en" />);

  expect(screen.getByRole("grid", { name: "April 2027" })).toBeInTheDocument();
});
