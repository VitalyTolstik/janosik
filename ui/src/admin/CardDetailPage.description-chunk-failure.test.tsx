import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/Toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ThemeProvider } from "@/hooks/use-theme";
import { I18nProvider } from "@/i18n";
import AdminApp from "./AdminApp";
import { adminApi } from "./admin-client";
import {
  adminCard,
  emptyAdminState,
  FakeAdminServer,
} from "./test/fake-admin-server";

const chunk = vi.hoisted(() => ({
  reject: undefined as ((error: Error) => void) | undefined,
}));
vi.mock(
  "@/components/editor/DescriptionEditor",
  () =>
    new Promise<never>((_resolve, reject) => {
      chunk.reject = reject;
    }),
);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps the description field identifiable and focuses its textarea fallback", async () => {
  vi.stubEnv("VITE_API_URL", "http://api.test/api/v1");
  adminApi.clearAccessToken();
  adminApi.onAuthLost = null;
  const state = emptyAdminState();
  state.cards = [adminCard({ id: "card-1", commentIds: [] })];
  const server = new FakeAdminServer(state);
  vi.stubGlobal("fetch", server.fetchImpl);
  vi.spyOn(console, "error").mockImplementation(() => {});

  render(
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/admin/cards/card-1"]}>
              <Routes>
                <Route path="/admin/*" element={<AdminApp />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </ToastProvider>
      </I18nProvider>
    </ThemeProvider>,
  );

  fireEvent.pointerDown(
    await screen.findByTestId("admin-card-detail-actions"),
    {
      button: 0,
    },
  );
  fireEvent.click(await screen.findByTestId("admin-card-edit-description"));
  const dialog = within(
    await screen.findByTestId("admin-card-description-dialog"),
  );
  const inputWrapper = dialog.getByTestId("admin-card-description-input");
  expect(within(inputWrapper).queryByRole("textbox")).toBeNull();

  await waitFor(() => expect(chunk.reject).toBeTypeOf("function"));
  await act(async () =>
    chunk.reject?.(new Error("Description chunk could not load")),
  );

  const input = await within(inputWrapper).findByRole("textbox", {
    name: "Description",
  });
  expect(dialog.getByTestId("admin-card-description-input")).toBe(inputWrapper);
  input.blur();
  await userEvent.click(dialog.getByText("Description", { selector: "label" }));
  expect(input).toHaveFocus();
  await userEvent.type(input, "Description entered in the fallback");
  await userEvent.click(dialog.getByTestId("admin-card-description-submit"));
  await waitFor(() =>
    expect(state.cardDescriptions["card-1"]).toBe(
      "Description entered in the fallback",
    ),
  );
});
