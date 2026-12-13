import { expect, it, vi } from "vitest";
import * as shared from "@janosik/shared";
import { FakeAdminServer } from "./fake-admin-server";

it("returns a stable validation error when a board command cannot be applied", async () => {
  const reducer = vi
    .spyOn(shared, "boardReducer")
    .mockImplementationOnce(() => {
      throw new Error("private diagnostic detail");
    });
  try {
    const response = await new FakeAdminServer().fetchImpl(
      "/api/v1/admin/boards/b-1/commands",
      {
        method: "POST",
        body: JSON.stringify({ action: { type: "ADD_CARD" } }),
      },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "Invalid board action" });
  } finally {
    reducer.mockRestore();
  }
});
