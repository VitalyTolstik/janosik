import {
  BadRequestException,
  Body,
  Controller,
  Header,
  Param,
  Put,
  Req,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { ApiTokenService } from "@/auth/api-token.service";
import { AdminJwtAuthGuard } from "./admin-jwt-auth.guard";
import type { AdminSessionRequest } from "./admin-session";
import type { AdminPrincipal } from "./admin.types";
import { CurrentAdmin } from "./current-admin.decorator";
import { AdminPauseUserKeysDto } from "./dto/admin-pause-user-keys.dto";

@UseGuards(AdminJwtAuthGuard)
@Controller("admin/extensions")
export class AdminExtensionKeysController {
  constructor(private readonly tokens: ApiTokenService) {}

  @Put(":extensionKey/user-key-pause")
  @Header("Cache-Control", "no-store")
  pauseUserKeys(
    @Param("extensionKey") extensionKey: string,
    @Body() input: AdminPauseUserKeysDto,
    @CurrentAdmin() admin: AdminPrincipal,
    @Req() request: Request & AdminSessionRequest,
  ): Promise<{ paused: number }> {
    if (!/^x-[a-z0-9][a-z0-9-]{0,62}$/u.test(extensionKey)) {
      throw new BadRequestException("Invalid extension key");
    }
    const session = request.adminSession;
    if (!session || session.adminId !== admin.id)
      throw new UnauthorizedException();
    return this.tokens.pauseSelectedForMaster(
      extensionKey,
      input,
      admin,
      session.familyId,
    );
  }
}
