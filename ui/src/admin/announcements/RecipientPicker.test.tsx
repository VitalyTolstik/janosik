import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { ApiError } from "@/api/client";
import { adminApi } from "../admin-client";
import { adminUser } from "../test/fake-admin-server";
import { RecipientPicker } from "./RecipientPicker";

it("clears prior recipients while a different directory search is pending or refused", async () => {
  const list = vi.spyOn(adminApi, "listUsers");
  list.mockResolvedValueOnce({
    items: [adminUser({ email: "alice@example.com" })],
    total: 1,
    limit: 6,
    offset: 0,
  });
  list.mockRejectedValueOnce(new ApiError(503, null));
  const onChange = vi.fn();
  try {
    render(
      <I18nProvider>
        <RecipientPicker recipients={[]} onChange={onChange} />
      </I18nProvider>,
    );
    const search = screen.getByTestId("admin-announcement-recipients");
    fireEvent.change(search, { target: { value: "alice" } });
    expect(
      await screen.findByRole("button", { name: /alice@example.com/ }),
    ).toBeVisible();
    fireEvent.change(search, { target: { value: "bob" } });
    expect(
      screen.queryByRole("button", { name: /alice@example.com/ }),
    ).toBeNull();
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith({ search: "bob", limit: 6 }),
    );
    expect(
      screen.queryByRole("button", { name: /alice@example.com/ }),
    ).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  } finally {
    list.mockRestore();
  }
});
