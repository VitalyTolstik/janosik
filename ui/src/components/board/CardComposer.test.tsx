import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { CardComposer } from "@/components/board/CardComposer";
import { ToastProvider } from "@/components/Toast";
import { I18nProvider } from "@/i18n";
import { LIMITS, type Label } from "@janosik/shared";

const labels: Label[] = [
  { id: "l1", name: "Design", color: "brand" },
  { id: "l2", name: "Urgent", color: "red" },
];

function renderComposer() {
  const onSubmit = vi.fn();
  render(
    <I18nProvider>
      <CardComposer labels={labels} onSubmit={onSubmit} />
    </I18nProvider>,
  );
  return onSubmit;
}

function openAndType(text: string) {
  fireEvent.click(screen.getByRole("button", { name: /Add a card/i }));
  const textbox = screen.getByPlaceholderText(/Enter a title/i);
  fireEvent.change(textbox, { target: { value: text } });
  return textbox;
}

describe("CardComposer", () => {
  it("uses Enter to finish an IME candidate before submitting the completed title", () => {
    const onSubmit = renderComposer();
    const input = openAndType("北");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "北海道" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("北海道", []);
  });

  it("offers board labels as toggle chips while composing", () => {
    renderComposer();
    // Idle state: no labels yet — they appear only while composing.
    expect(screen.queryByTestId("composer-labels")).toBeNull();
    openAndType("");
    expect(screen.getByTestId("composer-labels")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Design" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Urgent" })).toBeInTheDocument();
  });

  it("passes the picked label ids to onSubmit", () => {
    const onSubmit = renderComposer();
    openAndType("New card");

    // Select "Urgent" then "Design" — order of click defines the ids.
    fireEvent.click(screen.getByRole("button", { name: "Urgent" }));
    fireEvent.click(screen.getByRole("button", { name: "Design" }));
    expect(screen.getByRole("button", { name: "Urgent" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Design" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: /Add card/i }));
    expect(onSubmit).toHaveBeenCalledWith("New card", ["l2", "l1"]);
  });

  it("explains the label limit and lets the user replace a selection", () => {
    const choices: Label[] = Array.from(
      { length: LIMITS.labelsPerCard + 1 },
      (_, i) => ({
        id: `label-${i}`,
        name: `Label ${i}`,
        color: "red",
      }),
    );
    const onSubmit = vi.fn();
    render(
      <I18nProvider>
        <ToastProvider>
          <CardComposer labels={choices} onSubmit={onSubmit} />
        </ToastProvider>
      </I18nProvider>,
    );
    const input = openAndType("My card");
    for (const label of choices) fireEvent.click(screen.getByText(label.name));
    expect(screen.getByTestId("toast")).toHaveTextContent(
      `at most ${LIMITS.labelsPerCard} labels`,
    );
    fireEvent.click(screen.getByText(choices[0].name));
    fireEvent.click(screen.getByText(choices.at(-1)!.name));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith(
      "My card",
      choices.slice(1).map(({ id }) => id),
    );
  });

  it("can toggle a label back off before submitting", () => {
    const onSubmit = renderComposer();
    openAndType("Another card");
    fireEvent.click(screen.getByRole("button", { name: "Urgent" }));
    fireEvent.click(screen.getByRole("button", { name: "Urgent" })); // off
    fireEvent.click(screen.getByRole("button", { name: /Add card/i }));
    expect(onSubmit).toHaveBeenCalledWith("Another card", []);
  });

  it("submits without label ids when no label was picked", () => {
    const onSubmit = renderComposer();
    openAndType("Plain card");
    fireEvent.click(screen.getByRole("button", { name: /Add card/i }));
    expect(onSubmit).toHaveBeenCalledWith("Plain card", []);
  });

  it("resets the selection after a commit (rapid entry)", () => {
    const onSubmit = renderComposer();
    openAndType("First");
    fireEvent.click(screen.getByRole("button", { name: "Design" }));
    fireEvent.click(screen.getByRole("button", { name: /Add card/i }));
    expect(onSubmit).toHaveBeenCalledWith("First", ["l1"]);

    // Composer stays open; write a second card — no labels carried over.
    const textbox = screen.getByPlaceholderText(/Enter a title/i);
    fireEvent.change(textbox, { target: { value: "Second" } });
    fireEvent.click(screen.getByRole("button", { name: /Add card/i }));
    expect(onSubmit).toHaveBeenLastCalledWith("Second", []);
  });

  it("keeps an unlabelled title until the server confirms the retry", async () => {
    const onSubmit = renderComposer();
    let rejectWrite!: (result: { ok: false }) => void;
    onSubmit
      .mockReturnValueOnce(
        new Promise((resolve) => {
          rejectWrite = resolve;
        }),
      )
      .mockResolvedValueOnce({ ok: true, cardId: "created" });
    const input = openAndType("Retry this card");
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("Retry this card");
    expect(onSubmit).toHaveBeenCalledTimes(1);

    await act(async () => rejectWrite({ ok: false }));
    fireEvent.blur(input, { relatedTarget: document.body });
    expect(input).toHaveValue("Retry this card");
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(onSubmit.mock.calls).toEqual([
      ["Retry this card", []],
      ["Retry this card", []],
    ]);
    expect(input).toHaveValue("");
  });

  it("keeps the next draft independent of a late response after Escape", async () => {
    const onSubmit = renderComposer();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    onSubmit
      .mockImplementationOnce(async () => {
        await gate;
        return { ok: true, cardId: "first" };
      })
      .mockResolvedValue({ ok: true, cardId: "new" });
    const first = openAndType("First");
    fireEvent.click(screen.getByRole("button", { name: "Design" }));
    fireEvent.keyDown(first, { key: "Enter" });
    fireEvent.keyDown(first, { key: "Escape" });

    const next = openAndType("Second");
    await act(async () => fireEvent.keyDown(next, { key: "Enter" }));
    expect(next).toHaveValue("");
    fireEvent.change(next, { target: { value: "Third" } });
    fireEvent.click(screen.getByRole("button", { name: "Urgent" }));
    await act(async () => release());
    expect(next).toHaveValue("Third");
    await act(async () => {
      fireEvent.keyDown(next, { key: "Enter" });
    });
    expect(next).toHaveValue("");
    expect(onSubmit.mock.calls).toEqual([
      ["First", ["l1"]],
      ["Second", []],
      ["Third", ["l2"]],
    ]);
  });

  it("does not close when focus moves to a label chip (regression)", () => {
    const onSubmit = renderComposer();
    openAndType("Bug fix");
    const textarea = screen.getByPlaceholderText(/Enter a title/i);
    const chip = screen.getByRole("button", { name: "Design" });

    // Real browsers fire blur when the chip takes focus — the composer
    // must stay open and keep the typed title.
    fireEvent.blur(textarea, { relatedTarget: chip });
    expect(screen.getByPlaceholderText(/Enter a title/i)).toBeInTheDocument();
    expect(chip).toBeInTheDocument();

    // The chip still toggles, and the card is created with the label.
    fireEvent.click(chip);
    fireEvent.click(screen.getByRole("button", { name: /Add card/i }));
    expect(onSubmit).toHaveBeenCalledWith("Bug fix", ["l1"]);
  });

  it("closes when focus leaves the composer entirely", () => {
    renderComposer();
    openAndType("Draft");
    const textarea = screen.getByPlaceholderText(/Enter a title/i);

    // Focus moved outside the composer (body / another element) → cancel.
    fireEvent.blur(textarea, { relatedTarget: document.body });
    expect(screen.queryByPlaceholderText(/Enter a title/i)).toBeNull();
  });
});
