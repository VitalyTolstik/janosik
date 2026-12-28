import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseExport } from "@janosik/shared";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { downloadTextFile } from "@/utils/download";

/**
 * Crash fallback (TASK-21.2): it is rendered *after* something below has
 * already failed, so it must stand on its own without an i18n provider.
 * A reset requires a matching file and a separate confirmation.
 */

vi.mock("@/utils/download", () => ({
  downloadTextFile: vi.fn(),
  timestampedFilename: (prefix: string) => `${prefix}.json`,
}));

const BOARDS_KEY = "janosik-boards";

const BOARDS = [
  {
    id: "b-1",
    title: "Alpha",
    columns: [],
    cards: {},
    labels: [],
    createdAt: 1,
    updatedAt: 1,
  },
];

function Boom(): never {
  throw new Error("boom");
}

function renderCrashed() {
  return render(
    <ErrorBoundary>
      <Boom />
    </ErrorBoundary>,
  );
}

function beginReset() {
  renderCrashed();
  fireEvent.click(screen.getByTestId("error-reset"));
  return screen.getByTestId("error-reset-confirm");
}

function downloadBackup() {
  fireEvent.click(screen.getByTestId("error-reset-download"));
  expect(downloadTextFile).toHaveBeenCalled();
  const [filename, payload] = vi.mocked(downloadTextFile).mock.lastCall!;
  return { filename, payload };
}

function selectBackup(filename: string, payload: string) {
  const file = new File([payload], filename, { type: "application/json" });
  fireEvent.change(screen.getByLabelText("Select the saved backup"), {
    target: { files: [file] },
  });
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(downloadTextFile).mockReset();
  localStorage.clear();
});

describe("ErrorBoundary", () => {
  it("renders a self-contained English fallback with no i18n provider", () => {
    renderCrashed();
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(screen.getByTestId("error-reset")).toBeInTheDocument();
    const panel = screen.getByTestId("app-error-screen");
    expect(panel.querySelector("details, summary, code")).toBeNull();
    expect(panel.innerHTML).not.toMatch(/boom|app version|support code|web_/i);
    expect(screen.getByRole("button", { name: "Reload page" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Go to boards" })).toBeVisible();
    expect(
      document.querySelector(".group .janosik-feather"),
    ).toBeInTheDocument();
  });

  it("asks for confirmation instead of erasing straight away", () => {
    localStorage.setItem(BOARDS_KEY, JSON.stringify(BOARDS));
    const erase = beginReset();

    expect(screen.getByText("Erase local data?")).toBeVisible();
    expect(screen.getByTestId("error-reset-download")).toHaveFocus();
    expect(erase).toBeDisabled();
    expect(localStorage.getItem(BOARDS_KEY)).not.toBeNull();
    expect(downloadTextFile).not.toHaveBeenCalled();
  });

  it("cancelling the confirmation leaves the data alone", () => {
    localStorage.setItem(BOARDS_KEY, JSON.stringify(BOARDS));
    beginReset();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(screen.getByTestId("error-reset")).toHaveFocus();
    expect(localStorage.getItem(BOARDS_KEY)).not.toBeNull();
    expect(downloadTextFile).not.toHaveBeenCalled();
  });

  it("keeps all data if the browser silently blocks the download", () => {
    const raw = JSON.stringify(BOARDS);
    localStorage.setItem(BOARDS_KEY, raw);
    localStorage.setItem("vortex-boards", "legacy data");
    const erase = beginReset();
    downloadBackup();

    expect(erase).toBeDisabled();
    fireEvent.click(erase);
    expect(localStorage.getItem(BOARDS_KEY)).toBe(raw);
    expect(localStorage.getItem("vortex-boards")).toBe("legacy data");
  });

  it("keeps data when trying to download the copy throws", () => {
    const raw = JSON.stringify(BOARDS);
    localStorage.setItem(BOARDS_KEY, raw);
    vi.mocked(downloadTextFile).mockImplementationOnce(() => {
      throw new Error("Download unavailable");
    });
    const erase = beginReset();
    downloadBackup();

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not start the download",
    );
    expect(erase).toBeDisabled();
    expect(localStorage.getItem(BOARDS_KEY)).toBe(raw);
  });

  it("rejects a different file with the same name and size", async () => {
    const raw = JSON.stringify(BOARDS);
    localStorage.setItem(BOARDS_KEY, raw);
    const erase = beginReset();
    const { filename, payload } = downloadBackup();
    selectBackup(filename, payload.replace("Alpha", "Other"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "does not match",
    );
    expect(erase).toBeDisabled();
    expect(localStorage.getItem(BOARDS_KEY)).toBe(raw);
  });

  it("erases only app data after verifying a file that the data menu can import", async () => {
    localStorage.setItem(BOARDS_KEY, JSON.stringify(BOARDS));
    localStorage.setItem(`${BOARDS_KEY}.corrupt.1`, "{raw quarantine");
    localStorage.setItem("vortex-boards", "legacy data");
    localStorage.setItem("unrelated-app-key", "keep me");
    const erase = beginReset();
    const { filename, payload } = downloadBackup();
    expect(filename).toContain("janosik-before-reset");
    expect(parseExport(payload)).toMatchObject([{ id: "b-1", title: "Alpha" }]);
    expect(JSON.parse(payload).browserStorage).toEqual({
      [BOARDS_KEY]: JSON.stringify(BOARDS),
      [`${BOARDS_KEY}.corrupt.1`]: "{raw quarantine",
      "vortex-boards": "legacy data",
    });

    selectBackup(filename, payload);
    expect(await screen.findByText(/You can import the boards/)).toBeVisible();
    expect(localStorage.getItem(BOARDS_KEY)).not.toBeNull();
    expect(erase).toBeEnabled();
    fireEvent.click(erase);
    expect(localStorage.getItem(BOARDS_KEY)).toBeNull();
    expect(localStorage.getItem(`${BOARDS_KEY}.corrupt.1`)).toBeNull();
    expect(localStorage.getItem("vortex-boards")).toBeNull();
    expect(localStorage.getItem("unrelated-app-key")).toBe("keep me");
  });

  it.each(["{not json", "[null]"])(
    "retains damaged data %s in the verified file",
    async (raw) => {
      localStorage.setItem(BOARDS_KEY, raw);
      const erase = beginReset();
      const { filename, payload } = downloadBackup();
      expect(JSON.parse(payload).browserStorage[BOARDS_KEY]).toBe(raw);

      selectBackup(filename, payload);
      expect(
        await screen.findByText(/It contains the original data/),
      ).toBeVisible();
      fireEvent.click(erase);
      expect(localStorage.getItem(BOARDS_KEY)).toBeNull();
    },
  );

  it("blocks erasing newer data after a verified copy becomes stale", async () => {
    localStorage.setItem(BOARDS_KEY, JSON.stringify(BOARDS));
    const erase = beginReset();
    const { filename, payload } = downloadBackup();
    selectBackup(filename, payload);
    await screen.findByText(/You can import the boards/);

    localStorage.setItem(BOARDS_KEY, "newer data");
    localStorage.setItem("vortex-new", "other newer data");
    fireEvent.click(erase);
    expect(screen.getByRole("alert")).toHaveTextContent("Local data changed");
    expect(erase).toBeDisabled();
    expect(localStorage.getItem(BOARDS_KEY)).toBe("newer data");
    expect(localStorage.getItem("vortex-new")).toBe("other newer data");
  });

  it("supports an empty board collection", async () => {
    localStorage.setItem(BOARDS_KEY, "[]");
    const erase = beginReset();
    const { filename, payload } = downloadBackup();
    expect(parseExport(payload)).toEqual([]);
    selectBackup(filename, payload);
    await screen.findByText(/You can import the boards/);
    fireEvent.click(erase);
    expect(localStorage.getItem(BOARDS_KEY)).toBeNull();
  });

  it("allows a reset without a backup when there is no app data", () => {
    localStorage.setItem("unrelated-app-key", "keep me");
    const erase = beginReset();

    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(erase).toBeEnabled();
    expect(
      screen.queryByTestId("error-reset-download"),
    ).not.toBeInTheDocument();
    fireEvent.click(erase);
    expect(localStorage.getItem("unrelated-app-key")).toBe("keep me");
  });

  it("cannot erase data when local storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
    localStorage.setItem(BOARDS_KEY, JSON.stringify(BOARDS));
    const erase = beginReset();
    fireEvent.click(screen.getByTestId("error-reset-download"));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not read local storage",
    );
    expect(erase).toBeDisabled();
    expect(downloadTextFile).not.toHaveBeenCalled();
  });
});

describe("compact fallback close (TASK-156 review)", () => {
  it("closes through onReset and remounts the children", () => {
    let broken = true;
    function Fickle() {
      if (broken) throw new Error("boom");
      return <div data-testid="recovered">fine</div>;
    }
    const onReset = vi.fn(() => {
      broken = false;
    });
    render(
      <ErrorBoundary compact onReset={onReset}>
        <Fickle />
      </ErrorBoundary>,
    );

    expect(screen.getByTestId("error-compact")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("error-compact-close"));

    expect(onReset).toHaveBeenCalledTimes(1);
    // The boundary cleared its error and the children rendered again.
    expect(screen.getByTestId("recovered")).toBeInTheDocument();
    expect(screen.queryByTestId("error-compact")).toBeNull();
  });

  it("tells the owner immediately when a route fallback must close", () => {
    const onError = vi.fn();
    render(
      <ErrorBoundary compact onError={onError}>
        <Boom />
      </ErrorBoundary>,
    );

    expect(onError).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("error-compact")).toBeInTheDocument();
  });

  it("keeps the reload escape hatch when no onReset is given", () => {
    render(
      <ErrorBoundary compact>
        <Boom />
      </ErrorBoundary>,
    );

    expect(screen.getByTestId("error-compact")).toBeInTheDocument();
    // No close action without an owner-provided reset — only the reload.
    expect(screen.queryByTestId("error-compact-close")).toBeNull();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });
});
