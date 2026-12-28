import {
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type RefObject,
} from "react";
import { Check, RotateCcw, Upload } from "lucide-react";
import { DISPLAY_NAME_MAX, type UserAvatarColor } from "@janosik/shared";

import { api, ApiError } from "@/api/client";
import { useAuth } from "@/auth/AuthContext";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/Toast";
import { useAvatarObjectUrl } from "@/hooks/use-avatar-object-url";
import { useRetryCountdown } from "@/hooks/use-retry-countdown";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  AVATAR_COLOR_KEYS,
  avatarColorClass,
  avatarColorKey,
  userInitials,
} from "@/utils/avatar";

/**
 * Profile section (TASK-36.1): the avatar preview and palette picker, the
 * editable display name and the sign-in email. Since TASK-51 the email can
 * be changed through the double opt-in flow (password proof + code to the
 * new address); the field itself stays read-only. RP-08: the flow lives in
 * the account panel's nested `email-change` view, which `onOpenEmailChange`
 * opens in place of this section.
 */
export function ProfileSection({
  onOpenEmailChange,
  suspended = false,
  changeEmailButtonRef,
}: {
  onOpenEmailChange: () => void;
  suspended?: boolean;
  changeEmailButtonRef?: RefObject<HTMLButtonElement>;
}) {
  const { user, updateUser } = useAuth();
  const { t } = useI18n();
  const toast = useToast();
  const [name, setName] = useState(user?.displayName ?? "");
  const [color, setColor] = useState<UserAvatarColor | null>(
    user?.avatarColor ?? null,
  );
  // TASK-153: the documented digest opt-out was unreachable from the UI.
  const [digest, setDigest] = useState(user?.notifyDigest ?? true);
  const [attention, setAttention] = useState(user?.notifyAttention ?? true);
  // INBOX-08: mention mail is a separate preference from operational alerts.
  const [mentions, setMentions] = useState(user?.notifyMentions ?? true);
  const [saving, setSaving] = useState(false);
  const retryProfile = useRetryCountdown();
  const [uploading, setUploading] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);

  if (user === null || suspended) return null;

  const trimmed = name.trim();
  const attentionChanged = attention !== (user.notifyAttention ?? true);
  const mentionsChanged = mentions !== (user.notifyMentions ?? true);
  const profileChanged =
    trimmed !== (user.displayName ?? "") ||
    color !== user.avatarColor ||
    digest !== (user.notifyDigest ?? true);
  const dirty = profileChanged || attentionChanged || mentionsChanged;
  const profileRateLimited = profileChanged && retryProfile.seconds > 0;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!dirty || saving || profileRateLimited) return;
    const previousAttention = user.notifyAttention ?? true;
    const previousMentions = user.notifyMentions ?? true;
    let next = user;
    setSaving(true);
    try {
      if (profileChanged) {
        try {
          next = await api.updateProfile({
            displayName: trimmed === "" ? null : trimmed,
            avatarColor: color,
            notifyDigest: digest,
          });
        } catch (error) {
          setAttention(previousAttention);
          setMentions(previousMentions);
          if (
            error instanceof ApiError &&
            error.status === 429 &&
            error.code === "free_write_rate"
          ) {
            const retryAfter = (error.body as { retryAfter?: unknown } | null)
              ?.retryAfter;
            if (
              typeof retryAfter === "number" &&
              Number.isFinite(retryAfter) &&
              retryAfter > 0
            ) {
              retryProfile.waitUntil(Date.now() + retryAfter * 1000);
              return;
            }
            if (
              error.quota?.resetAt !== undefined &&
              error.quota.resetAt > Date.now()
            ) {
              retryProfile.waitUntil(error.quota.resetAt);
              return;
            }
          }
          toast.error(t("account.profile.saveError"));
          return;
        }
        // Apply the profile result at once. A later settings failure must
        // not hide a profile write the server already accepted.
        updateUser(next);
        setName(next.displayName ?? "");
      }
      if (attentionChanged || mentionsChanged) {
        // TASK-166.9 / INBOX-08 own the e-mail switches: the dedicated
        // endpoint keeps them separate from the profile write.
        try {
          const settings = await api.updateNotificationSettings({
            ...(attentionChanged ? { notifyAttention: attention } : {}),
            ...(mentionsChanged ? { notifyMentions: mentions } : {}),
          });
          setAttention(settings.notifyAttention);
          setMentions(settings.notifyMentions);
          updateUser({
            ...next,
            ...(settings.notifyAttention
              ? { notifyAttention: undefined }
              : { notifyAttention: false }),
            ...(settings.notifyMentions
              ? { notifyMentions: undefined }
              : { notifyMentions: false }),
          });
        } catch {
          // The checkbox must never claim a setting the server refused.
          setAttention(previousAttention);
          setMentions(previousMentions);
          updateUser({
            ...next,
            ...(previousAttention
              ? { notifyAttention: undefined }
              : { notifyAttention: false }),
            ...(previousMentions
              ? { notifyMentions: undefined }
              : { notifyMentions: false }),
          });
          toast.error(
            t(
              attentionChanged
                ? "account.profile.attentionSaveError"
                : "account.profile.mentionSaveError",
            ),
          );
          return;
        }
      }
      toast.success(t("account.profile.saved"));
    } finally {
      setSaving(false);
    }
  };

  /** Photo upload (TASK-47): the server validates type and size. */
  const handlePhoto = async (file: File | undefined) => {
    if (!file || uploading) return;
    setUploading(true);
    try {
      const next = await api.uploadAvatar(file);
      updateUser(next);
      toast.success(t("account.profile.saved"));
    } catch (error) {
      if (error instanceof ApiError && error.status === 413) {
        toast.error(t("card.attachments.tooLarge", { max: 2 }));
      } else {
        toast.error(t("account.profile.avatarError"));
      }
    } finally {
      setUploading(false);
      if (photoInputRef.current) photoInputRef.current.value = "";
    }
  };

  return (
    <section className="space-y-5" data-testid="account-profile">
      <header className="space-y-1">
        <h3 className="text-ui-heading font-semibold">
          {t("account.profile.title")}
        </h3>
        <p className="text-ui-body text-muted-foreground">
          {t("account.profile.description")}
        </p>
      </header>

      <div className="rounded-lg border bg-muted/30 p-4">
        {/* The palette sits directly under the avatar (RP-08 review): the
            column reads as one unit and the swatches never squeeze into the
            narrow panel the way a side-by-side row did. */}
        <div className="flex flex-col items-center gap-2">
          {user.avatarPath ? (
            <AvatarImage
              userId={user.id}
              avatarPath={user.avatarPath}
              name={name}
              email={user.email}
            />
          ) : (
            <span
              aria-hidden
              data-testid="user-avatar"
              className={cn(
                "flex h-16 w-16 shrink-0 items-center justify-center rounded-full text-xl font-semibold text-[var(--avatar-ink)] shadow-sm",
                avatarColorClass(color ?? avatarColorKey(user.id)),
              )}
            >
              {userInitials(name, user.email)}
            </span>
          )}
          <input
            ref={photoInputRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="hidden"
            data-testid="avatar-photo-input"
            onChange={(event: ChangeEvent<HTMLInputElement>) =>
              void handlePhoto(event.target.files?.[0])
            }
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="avatar-photo-upload"
            className="max-lg:min-h-11"
            disabled={uploading}
            onClick={() => photoInputRef.current?.click()}
          >
            <Upload className="h-3.5 w-3.5" />
            {uploading
              ? t("account.profile.avatarUploading")
              : t("account.profile.avatarUpload")}
          </Button>
          <p className="max-w-[12rem] text-center text-ui-meta text-muted-foreground">
            {t("account.profile.avatarHint")}
          </p>
          <div className="pt-1">
            <p className="text-center text-ui-label font-medium text-muted-foreground">
              {t("account.profile.colorLabel")}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-3 pt-1.5">
              <button
                type="button"
                data-testid="avatar-color-auto"
                aria-label={t("account.profile.colorAuto")}
                aria-pressed={color === null}
                title={t("account.profile.colorAuto")}
                onClick={() => setColor(null)}
                className={cn(
                  "flex h-7 w-7 items-center justify-center rounded-full border border-dashed border-foreground/40 text-foreground/70 transition-transform hover:scale-110 max-lg:relative max-lg:before:absolute max-lg:before:-inset-[9px] max-lg:before:content-['']",
                  color === null &&
                    "ring-2 ring-ring ring-offset-2 ring-offset-background",
                )}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden />
              </button>
              {AVATAR_COLOR_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  data-testid={`avatar-color-${key}`}
                  aria-label={t("account.profile.color", { color: key })}
                  aria-pressed={color === key}
                  onClick={() => setColor(key)}
                  className={cn(
                    "flex h-7 w-7 items-center justify-center rounded-full text-white transition-transform hover:scale-110 max-lg:relative max-lg:before:absolute max-lg:before:-inset-2 max-lg:before:content-['']",
                    avatarColorClass(key),
                    color === key &&
                      "ring-2 ring-ring ring-offset-2 ring-offset-background",
                  )}
                >
                  {color === key ? (
                    <Check className="h-3.5 w-3.5" aria-hidden />
                  ) : null}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <form noValidate onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <label
            htmlFor="account-display-name"
            className="text-ui-label font-medium text-muted-foreground"
          >
            {t("account.profile.nameLabel")}
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              id="account-display-name"
              data-testid="account-display-name"
              value={name}
              maxLength={DISPLAY_NAME_MAX}
              placeholder={t("account.profile.namePlaceholder")}
              onChange={(event) => setName(event.target.value)}
              className="min-w-0 flex-[1_1_12rem]"
            />
            <Button
              type="submit"
              data-testid="account-profile-save"
              className="max-lg:min-h-11"
              aria-describedby={
                profileRateLimited ? "account-profile-retry" : undefined
              }
              disabled={!dirty || saving || profileRateLimited}
            >
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>
          {profileRateLimited && (
            <p
              id="account-profile-retry"
              role="status"
              className="text-ui-label text-muted-foreground"
            >
              {t("account.profile.retryIn", { seconds: retryProfile.seconds })}
            </p>
          )}
          <p className="text-ui-meta text-muted-foreground">
            {t("account.profile.nameHint", { max: DISPLAY_NAME_MAX })}
          </p>
        </div>

        <label
          htmlFor="account-notify-digest"
          className="flex cursor-pointer items-start gap-2 text-ui-label text-muted-foreground max-lg:min-h-11 max-lg:items-center"
        >
          <Checkbox
            id="account-notify-digest"
            data-testid="account-notify-digest"
            aria-label={t("account.profile.digest")}
            aria-describedby="account-notify-digest-hint"
            className="mt-0.5 disabled:opacity-50"
            checked={digest}
            disabled={saving}
            onCheckedChange={setDigest}
          />
          <span>
            {t("account.profile.digest")}
            <span
              id="account-notify-digest-hint"
              className="block text-ui-meta text-muted-foreground"
            >
              {t("account.profile.digestHint")}
            </span>
          </span>
        </label>

        <label
          htmlFor="account-notify-attention"
          className="flex cursor-pointer items-start gap-2 text-ui-label text-muted-foreground max-lg:min-h-11 max-lg:items-center"
        >
          <Checkbox
            id="account-notify-attention"
            data-testid="account-notify-attention"
            aria-label={t("account.profile.attention")}
            aria-describedby="account-notify-attention-hint"
            className="mt-0.5 disabled:opacity-50"
            checked={attention}
            disabled={saving}
            onCheckedChange={setAttention}
          />
          <span>
            {t("account.profile.attention")}
            <span
              id="account-notify-attention-hint"
              className="block text-ui-meta text-muted-foreground"
            >
              {t("account.profile.attentionHint")}
            </span>
          </span>
        </label>

        <label
          htmlFor="account-notify-mentions"
          className="flex cursor-pointer items-start gap-2 text-ui-label text-muted-foreground max-lg:min-h-11 max-lg:items-center"
        >
          <Checkbox
            id="account-notify-mentions"
            data-testid="account-notify-mentions"
            aria-label={t("account.profile.mentions")}
            aria-describedby="account-notify-mentions-hint"
            className="mt-0.5 disabled:opacity-50"
            checked={mentions}
            disabled={saving}
            onCheckedChange={setMentions}
          />
          <span>
            {t("account.profile.mentions")}
            <span
              id="account-notify-mentions-hint"
              className="block text-ui-meta text-muted-foreground"
            >
              {t("account.profile.mentionsHint")}
            </span>
          </span>
        </label>

        <div className="space-y-1.5">
          <label
            htmlFor="account-email"
            className="text-ui-label font-medium text-muted-foreground"
          >
            {t("account.profile.emailLabel")}
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              id="account-email"
              data-testid="account-email"
              value={user.email}
              disabled
              readOnly
              className="min-w-0 flex-[1_1_12rem] text-ui-label"
            />
            <Button
              type="button"
              variant="outline"
              data-testid="account-email-change"
              ref={changeEmailButtonRef}
              className="max-lg:min-h-11"
              onClick={onOpenEmailChange}
            >
              {t("account.email.change")}
            </Button>
          </div>
          <p className="text-ui-meta text-muted-foreground">
            {t("account.profile.emailHint")}
          </p>
        </div>
      </form>
    </section>
  );
}

/** The uploaded photo (TASK-47) — object URL via the authenticated fetch. */
function AvatarImage({
  userId,
  avatarPath,
}: {
  userId: string;
  avatarPath: string;
  name: string;
  email: string;
}) {
  const src = useAvatarObjectUrl(userId, avatarPath);
  return (
    <span
      aria-hidden
      className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-full shadow-sm"
    >
      {src ? (
        <img
          src={src}
          alt=""
          className="h-full w-full object-cover"
          draggable={false}
        />
      ) : (
        <Skeleton
          variant="circle"
          width={64}
          height={64}
          data-testid="account-avatar-skeleton"
        />
      )}
    </span>
  );
}
