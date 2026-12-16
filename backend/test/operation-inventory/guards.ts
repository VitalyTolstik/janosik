import type { CanActivate, Type } from "@nestjs/common";
import { AdminJwtAuthGuard } from "@/admin/admin-jwt-auth.guard";
import { UploadRateGuard } from "@/attachments/upload-rate.guard";
import { SessionOnlyGuard } from "@/auth/auth-principal";
import { JwtAuthGuard } from "@/auth/jwt-auth.guard";
import { PasswordResetThrottlerGuard } from "@/auth/password-reset-throttler.guard";
import { CardAccessGuard } from "@/common/card-access.guard";
import { MembershipGuard } from "@/common/membership.guard";
import { MaintenanceGuard } from "@/ops/maintenance.guard";
import { RealtimeFlagGuard } from "@/realtime/realtime-flag.guard";
import { ShareAccessGuard } from "@/share/share-access.guard";
import { ShareThrottlerGuard } from "@/share/share-throttler.guard";
import { ShareTrafficGuard } from "@/share/share-traffic.guard";
import { exempt, operation, type Decision, type Review } from "./decision";

function guard(owner: Type<CanActivate>, decision: Decision): Review {
  return { owner, method: "canActivate", source: "guard", decision };
}

// A request can terminate with 403 before its controller is reached.
// Both membership paths inherit JWT/PAT authentication as well.
const expiry = operation(
  "MembershipGuard.enforceMembership",
  "Remove an expired accepted membership during access checks, including GET",
  "Match membership ID, role and expiry. Reread a concurrent renewal.",
);

export const guardReviews = [
  guard(MembershipGuard, expiry),
  guard(CardAccessGuard, expiry),
  guard(
    JwtAuthGuard,
    operation(
      "ApiTokenService.authenticate",
      "PAT last use and rate counters",
      "Recheck active credentials. No new key allocation.",
    ),
  ),
  guard(
    AdminJwtAuthGuard,
    operation(
      "AdminJwtStrategy",
      "Session check and denied IP security event",
      "Revalidate the live master session for each request.",
    ),
  ),
  guard(
    PasswordResetThrottlerGuard,
    operation(
      "PasswordResetAuditService",
      "Rate-limit audit on refusal",
      "Record each denied request.",
    ),
  ),
  guard(SessionOnlyGuard, exempt("Reject non-session access.")),
  guard(UploadRateGuard, exempt("Transient upload budget.")),
  guard(ShareThrottlerGuard, exempt("Transient share traffic budget.")),
  guard(
    ShareTrafficGuard,
    exempt("Transient public traffic budgets by source and instance."),
  ),
  guard(
    ShareAccessGuard,
    exempt("Resolve share access and current board state."),
  ),
  guard(RealtimeFlagGuard, exempt("Check SSE feature availability.")),
  guard(
    MaintenanceGuard,
    exempt("Read maintenance mode and enforce availability."),
  ),
];
