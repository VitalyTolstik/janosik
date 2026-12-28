import type { ExecutionContext } from "@nestjs/common";
import { MaintenanceGuard } from "./maintenance.guard";
import type { OpsSettingsService } from "./ops-settings.service";

describe("MaintenanceGuard", () => {
  function context(originalUrl: string) {
    return {
      switchToHttp: () => ({
        getRequest: () => ({ originalUrl, method: "GET" }),
      }),
    } as ExecutionContext;
  }

  it("sets an explicit public notice when an operator configured one", async () => {
    const maintenance = jest
      .fn()
      .mockResolvedValue({ mode: true, message: " Back at 18:00 " });
    const guard = new MaintenanceGuard({
      maintenance,
    } as unknown as OpsSettingsService);
    await expect(
      guard.canActivate(context("/api/v1/boards")),
    ).rejects.toMatchObject({
      response: { details: { reason: "maintenance", notice: "Back at 18:00" } },
    });
    await expect(guard.canActivate(context("/api/v1/admin/ops"))).resolves.toBe(
      true,
    );
    maintenance.mockResolvedValue({ mode: false, message: " Back at 18:00 " });
    await expect(guard.canActivate(context("/api/v1/boards"))).resolves.toBe(
      true,
    );
  });

  it("omits the public notice when the operator left the message empty", async () => {
    const maintenance = jest
      .fn()
      .mockResolvedValue({ mode: true, message: " " });
    const guard = new MaintenanceGuard({
      maintenance,
    } as unknown as OpsSettingsService);
    await expect(
      guard.canActivate(context("/api/v1/boards")),
    ).rejects.toHaveProperty("response.details", { reason: "maintenance" });
  });
});
