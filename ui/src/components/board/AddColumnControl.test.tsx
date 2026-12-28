import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { AddColumnControl } from "@/components/board/AddColumnControl";
import { I18nProvider } from "@/i18n";

it("discards a cancelled column draft and restores focus to Add column", async () => {
  const user = userEvent.setup();
  const onSubmit = vi.fn();
  render(
    <I18nProvider>
      <AddColumnControl onSubmit={onSubmit} />
    </I18nProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Add column" }));
  await user.type(screen.getByRole("textbox"), "Draft column");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Add column" })).toHaveFocus();
  await user.keyboard("{Enter}");
  const title = screen.getByRole("textbox");
  expect(title).toHaveValue("");
  await user.type(title, "Second draft{Escape}");
  expect(screen.getByRole("button", { name: "Add column" })).toHaveFocus();
  expect(onSubmit).not.toHaveBeenCalled();
});
