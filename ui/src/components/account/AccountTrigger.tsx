import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { UserRound } from "lucide-react";

import { isApiEnabled } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { UserAvatar } from "@/components/ui/user-avatar";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { userInitials, userLabel } from "@/utils/avatar";
import { accountPath } from "@/utils/account-nav";

/**
 * The header entry to the account workspace panel (RP-08). The avatar button
 * navigates to `?account=profile`, so the panel is URL-driven like every
 * other workspace screen: middle-click, Cmd+click, cold refresh and the
 * notification deep links all land on the same place.
 *
 * Rendered without a server session (local mode, tests) the trigger simply
 * disappears — same guard the panel keeps.
 */
export function AccountTrigger({ compact = false }: { compact?: boolean }) {
  const { user } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();

  // The agents console asks for the API-key section through this event while
  // it is the visible screen, so the account panel is not mounted to hear it
  // itself. The trigger is permanently mounted in the header (the slot the old
  // AccountDialog owned), so it navigates to `?account=tokens` on the event —
  // the same hand-off the dialog made from here.
  useEffect(() => {
    if (!isApiEnabled()) return;
    const openTokens = () =>
      navigate(accountPath(location.pathname, location.search, "tokens"));
    window.addEventListener("janosik:open-api-keys", openTokens);
    return () =>
      window.removeEventListener("janosik:open-api-keys", openTokens);
  }, [location.pathname, location.search, navigate]);

  if (!isApiEnabled() || user === null) return null;

  const name = userLabel(user.displayName, user.email);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          data-testid="account-trigger"
          aria-label={`${t("account.aria")}: ${userInitials(
            user.displayName,
            user.email,
          )} ${name}`}
          className="rounded-full px-0 max-lg:h-11 max-lg:w-11 max-lg:min-w-11 max-lg:justify-center lg:h-8 lg:w-8 lg:min-w-8"
          onClick={() =>
            navigate(accountPath(location.pathname, location.search, "profile"))
          }
        >
          {/* The 390 mockup has no avatar in the header. Keep the account
              reachable with the same 44 px target and a neutral glyph. */}
          <UserRound
            className="hidden h-[18px] w-[18px] max-[760px]:block"
            aria-hidden
          />
          <UserAvatar
            userId={user.id}
            displayName={user.displayName}
            email={user.email}
            color={user.avatarColor}
            avatarPath={user.avatarPath}
            size="sm"
            className={cn("max-[760px]:hidden", compact && "h-[26px] w-[26px]")}
          />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t("account.tooltip")}</TooltipContent>
    </Tooltip>
  );
}
