import {
  announcementFallbackNotice,
  announcementFallbackSubjectPrefix,
  type AttentionNotificationType,
} from "@janosik/shared";
import type { MailLocale } from "./mail.types";

export { announcementFallbackNotice, announcementFallbackSubjectPrefix };

/**
 * Email templates (TASK-51). Table-based HTML — mail clients (Outlook,
 * Gmail) strip modern CSS — plus a plain-text alternative. Palette mirrors
 * the app (blue accent on white).
 *
 * `EMAIL_TEMPLATE_DEFAULTS` exposes the very same letters with `{{code}}` /
 * `{{minutes}}` / `{{email}}` placeholders instead of concrete values, so the
 * master panel's template editor shows exactly what the app sends (and can be
 * edited into an override). The builders below stay the single source: the
 * defaults are their English render with the placeholders put back.
 */

const BRAND = "Janosik";

function shell(title: string, bodyHtml: string, lang?: string): string {
  return `<!doctype html>
<html${lang ? ` lang="${lang}"` : ""}><body style="margin:0;padding:0;background:#f4f5f7;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background:#ffffff;border-radius:12px;border:1px solid #e4e4e7;">
        <tr><td style="padding:28px 32px 0 32px;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">
          <span style="font-size:18px;font-weight:700;color:#2563eb;">${BRAND}</span>
        </td></tr>
        <tr><td style="padding:12px 32px 0 32px;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">
          <h1 style="margin:0 0 16px 0;font-size:20px;line-height:1.3;color:#18181b;">${title}</h1>
          ${bodyHtml}
        </td></tr>
        <tr><td style="padding:24px 32px 28px 32px;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">
          <p style="margin:0;font-size:12px;line-height:1.5;color:#a1a1aa;">${BRAND}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

const CODE_STYLES =
  "display:inline-block;margin:8px 0 16px 0;padding:14px 24px;border-radius:10px;background:#eff6ff;border:1px solid #bfdbfe;font-size:30px;letter-spacing:8px;font-weight:700;color:#1e40af;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;";

/**
 * The registration confirmation email (TASK-53) — the 6-digit code that
 * activates a freshly created account.
 */
export function verificationCodeEmail(
  code: string,
  minutes: number | string,
  locale: MailLocale,
): { subject: string; text: string; html: string } {
  if (locale === "ru") {
    const text = [
      "Подтверждение email",
      "",
      `Ваш код: ${code}`,
      "",
      `Код действует ${minutes} минут и работает один раз.`,
      "Если вы не создавали аккаунт — просто проигнорируйте это письмо.",
    ].join("\n");
    return {
      subject: `${BRAND}: код подтверждения ${code}`,
      text,
      html: shell(
        "Подтверждение email",
        `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Введите этот код, чтобы активировать аккаунт:</p>
         <span ${codeStyleAttr()}>${code}</span>
         <p style="margin:0 0 8px 0;font-size:13px;line-height:1.6;color:#52525b;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Код действует ${minutes} минут и работает один раз.<br>Если вы не создавали аккаунт — просто проигнорируйте письмо.</p>`,
      ),
    };
  }
  const text = [
    "Confirm your email",
    "",
    `Your code: ${code}`,
    "",
    `The code expires in ${minutes} minutes and works once.`,
    "If you did not create an account, ignore this message.",
  ].join("\n");
  return {
    subject: `${BRAND}: confirmation code ${code}`,
    text,
    html: shell(
      "Confirm your email",
      `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Enter this code to activate your account:</p>
       <span ${codeStyleAttr()}>${code}</span>
       <p style="margin:0 0 8px 0;font-size:13px;line-height:1.6;color:#52525b;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">The code expires in ${minutes} minutes and works once.<br>If you did not create an account, ignore this message.</p>`,
    ),
  };
}

/**
 * TASK-166: the one-time code an OAuth-only account receives before the
 * self-service `DELETE /users/me`. It is deliberately worded as a warning,
 * not a routine confirmation.
 */
export function accountDeletionCodeEmail(
  code: string,
  minutes: number | string,
  locale: MailLocale,
): { subject: string; text: string; html: string } {
  if (locale === "ru") {
    const title = "Удаление аккаунта";
    const text = [
      title,
      "",
      `Ваш код: ${code}`,
      "",
      `Код действует ${minutes} минут и работает один раз.`,
      "Если вы не запрашивали удаление аккаунта, смените пароль и проигнорируйте письмо.",
    ].join("\n");
    return {
      subject: `${BRAND}: код удаления аккаунта ${code}`,
      text,
      html: shell(
        title,
        `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Введите этот код, чтобы подтвердить удаление аккаунта:</p>
         <span ${codeStyleAttr()}>${code}</span>
         <p style="margin:0 0 8px 0;font-size:13px;line-height:1.6;color:#52525b;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Код действует ${minutes} минут и работает один раз.<br>Если вы не запрашивали удаление — смените пароль и проигнорируйте письмо.</p>`,
      ),
    };
  }
  const title = "Delete your account";
  const text = [
    title,
    "",
    `Your code: ${code}`,
    "",
    `The code expires in ${minutes} minutes and works once.`,
    "If you did not request account deletion, change your password and ignore this message.",
  ].join("\n");
  return {
    subject: `${BRAND}: account deletion code ${code}`,
    text,
    html: shell(
      title,
      `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Enter this code to confirm account deletion:</p>
       <span ${codeStyleAttr()}>${code}</span>
       <p style="margin:0 0 8px 0;font-size:13px;line-height:1.6;color:#52525b;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">The code expires in ${minutes} minutes and works once.<br>If you did not request deletion, change your password and ignore this message.</p>`,
    ),
  };
}

/** A single-use, high-entropy password recovery code. */
export function passwordResetEmail(
  code: string,
  locale: MailLocale,
): { subject: string; text: string; html: string } {
  const ru = locale === "ru";
  const title = ru ? "Восстановление пароля" : "Reset your password";
  const instruction = ru
    ? "Введите этот код на странице восстановления пароля:"
    : "Enter this code on the password recovery page:";
  const notice = ru
    ? "Код действует 15 минут и используется один раз. Если вы не запрашивали восстановление, проигнорируйте письмо."
    : "This code expires in 15 minutes and can be used once. If you did not request a reset, ignore this email.";
  return {
    subject: `${BRAND}: ${title}`,
    text: `${title}\n\n${instruction}\n${code}\n\n${notice}`,
    html: shell(
      title,
      `<p>${instruction}</p><p style="font-family:monospace;font-size:18px;word-break:break-all">${code}</p><p>${notice}</p>`,
    ),
  };
}

/** The verification code email — sent to the NEW address. */
export function emailChangeCodeEmail(
  code: string,
  minutes: number | string,
  locale: MailLocale,
): { subject: string; text: string; html: string } {
  if (locale === "ru") {
    const text = [
      "Код подтверждения смены email",
      "",
      `Ваш код: ${code}`,
      "",
      `Код действует ${minutes} минут и работает один раз.`,
      "Если вы не запрашивали смену email — просто проигнорируйте это письмо, адрес не изменится.",
    ].join("\n");
    return {
      subject: `${BRAND}: код подтверждения ${code}`,
      text,
      html: shell(
        "Код подтверждения смены email",
        `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Введите этот код, чтобы подтвердить новый адрес:</p>
         <span ${codeStyleAttr()}>${code}</span>
         <p style="margin:0 0 8px 0;font-size:13px;line-height:1.6;color:#52525b;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Код действует ${minutes} минут и работает один раз.<br>Если вы не запрашивали смену email — просто проигнорируйте письмо, адрес не изменится.</p>`,
      ),
    };
  }
  const text = [
    "Email change verification code",
    "",
    `Your code: ${code}`,
    "",
    `The code expires in ${minutes} minutes and works once.`,
    "If you did not request an email change, ignore this message — nothing will change.",
  ].join("\n");
  return {
    subject: `${BRAND}: verification code ${code}`,
    text,
    html: shell(
      "Email change verification code",
      `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Enter this code to confirm your new email address:</p>
       <span ${codeStyleAttr()}>${code}</span>
       <p style="margin:0 0 8px 0;font-size:13px;line-height:1.6;color:#52525b;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">The code expires in ${minutes} minutes and works once.<br>If you did not request an email change, ignore this message — nothing will change.</p>`,
    ),
  };
}

function codeStyleAttr(): string {
  return `style="${CODE_STYLES.replace(/"/g, "&quot;")}"`;
}

/** The notice email — sent to the OLD address after the change. */
export function emailChangedNoticeEmail(
  newEmail: string,
  locale: MailLocale,
): { subject: string; text: string; html: string } {
  if (locale === "ru") {
    return {
      subject: `${BRAND}: email аккаунта изменён`,
      text: [
        "Email вашего аккаунта изменён.",
        "",
        `Старый адрес: этот`,
        `Новый адрес: ${newEmail}`,
        "",
        "Все прочие сессии завершены. Если это были не вы — срочно смените пароль и свяжитесь с администратором.",
      ].join("\n"),
      html: shell(
        "Email аккаунта изменён",
        `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Вход теперь выполняется через <b>${escapeHtml(newEmail)}</b>. Все прочие сессии завершены.</p>
         <p style="margin:0;font-size:13px;line-height:1.6;color:#52525b;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Если это были не вы — срочно смените пароль и свяжитесь с администратором.</p>`,
      ),
    };
  }
  return {
    subject: `${BRAND}: your account email was changed`,
    text: [
      "The email of your account was changed.",
      "",
      "Old address: this one",
      `New address: ${newEmail}`,
      "",
      "All other sessions were signed out. If this was not you, change your password immediately and contact your administrator.",
    ].join("\n"),
    html: shell(
      "Your account email was changed",
      `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">You now sign in with <b>${escapeHtml(newEmail)}</b>. All other sessions were signed out.</p>
       <p style="margin:0;font-size:13px;line-height:1.6;color:#52525b;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">If this was not you, change your password immediately and contact your administrator.</p>`,
    ),
  };
}

/** English singular/plural for a numeric count. */
function countForm(count: string | number, one: string, many: string): string {
  return Number(count) === 1 ? one : many;
}

/** Russian plural form for a count (`1 изменение`, `2 изменения`, `5 изменений`). */
function russianForm(
  count: string | number,
  one: string,
  few: string,
  many: string,
): string {
  const value = Number(count);
  if (!Number.isFinite(value)) return many;
  const form = new Intl.PluralRules("ru").select(Math.abs(value));
  return form === "one" ? one : form === "few" ? few : many;
}

/** Pre-renderable count phrase for a digest; the default editor uses it. */
export function digestCountLabel(
  count: string | number,
  locale: MailLocale,
): string {
  return locale === "ru"
    ? `${count} ${russianForm(count, "изменение", "изменения", "изменений")}`
    : `${count} ${Number(count) === 1 ? "change" : "changes"}`;
}

/** Pre-renderable count phrase for a due reminder; the default editor uses it. */
export function dueCountLabel(
  count: string | number,
  locale: MailLocale,
): string {
  return locale === "ru"
    ? `${count} ${russianForm(count, "задача", "задачи", "задач")}`
    : `${count} ${Number(count) === 1 ? "task" : "tasks"}`;
}

/**
 * Periodic board digest (TASK-72): what changed on a board in the window.
 * `{{board}}`, `{{count}}`, `{{hours}}` are editable placeholders. TASK-166.9
 * adds an optional attention summary (`{{attention}}`): the categories count
 * distinct, deduplicated attention rows since the previous digest.
 */
export function digestEmail(
  board: string,
  count: string | number,
  hours: string | number,
  locale: MailLocale,
  attention: DigestAttentionCount[] | string = [],
): { subject: string; text: string; html: string } {
  const attentionHtml =
    typeof attention === "string"
      ? attention
      : digestAttentionHtml(attention, locale);
  const attentionText =
    typeof attention === "string"
      ? attention === ""
        ? ""
        : `\n\n${htmlToText(attention)}`
      : digestAttentionText(attention, locale);
  const preRendered = count === "{{countLabel}}";
  const countLabel = preRendered
    ? "{{countLabel}}"
    : digestCountLabel(count, locale);
  if (locale === "ru") {
    return {
      subject: `${BRAND}: ${board} — изменений: ${count}`,
      text: `В доске «${board}» за последние ${hours} ч было ${countLabel}.${attentionText}`,
      html: shell(
        "Изменения на доске",
        `<p style="margin:0;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">В доске <b>${escapeHtml(String(board))}</b> за последние <b>${hours}</b> ч было <b>${countLabel}</b>.</p>${attentionHtml}`,
      ),
    };
  }
  if (preRendered) {
    // Editable default: neutral verbs, so filling `1` never yields
    // “there were 1 change”. `countLabel` is pre-rendered by the service.
    return {
      subject: `${BRAND}: ${board} — ${countLabel}`,
      text: `Board activity on "${board}" in the last ${hours} h: ${countLabel}.${attentionText}`,
      html: shell(
        "Board activity",
        `<p style="margin:0;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Board activity on <b>${escapeHtml(String(board))}</b> in the last <b>${hours}</b> h: <b>${countLabel}</b>.</p>${attentionHtml}`,
      ),
    };
  }
  const verb = countForm(count, "was", "were");
  return {
    subject: `${BRAND}: ${board} — ${countLabel}`,
    text: `In "${board}" there ${verb} ${countLabel} in the last ${hours} h.${attentionText}`,
    html: shell(
      "Board activity",
      `<p style="margin:0;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">In <b>${escapeHtml(String(board))}</b> there ${verb} <b>${countLabel}</b> in the last <b>${hours}</b> h.</p>${attentionHtml}`,
    ),
  };
}

/** One aggregated attention category in a digest. */
export interface DigestAttentionCount {
  type: AttentionNotificationType;
  count: number;
}

const DIGEST_ATTENTION_LABELS: Record<
  AttentionNotificationType,
  { en: string; ru: string }
> = {
  "approval.requested": {
    en: "approvals requested",
    ru: "запросов на подтверждение",
  },
  "approval.decided": {
    en: "approval decisions",
    ru: "решений по запросам",
  },
  "approval.cancelled": {
    en: "cancelled approvals",
    ru: "отменённых запросов",
  },
  "approval.consumed": {
    en: "applied approvals",
    ru: "применённых запросов",
  },
  "approval.expired": {
    en: "expired approvals",
    ru: "истёкших запросов",
  },
  "agent.blocked": { en: "blocked agents", ru: "заблокированных агентов" },
  "agent.needs_human": {
    en: "agents waiting for a human",
    ru: "агентов ждут человека",
  },
  "comment.mention": { en: "mentions", ru: "упоминаний" },
  "card.assigned": {
    en: "assignment updates",
    ru: "обновлений о назначениях",
  },
  "claim.expired": { en: "expired claims", ru: "истёкших захватов" },
  "quota.exceeded": { en: "limit warnings", ru: "предупреждений о лимитах" },
  "token.revoked": { en: "revoked API keys", ru: "отозванных API-ключей" },
};

export function digestAttentionHtml(
  attention: DigestAttentionCount[],
  locale: MailLocale,
): string {
  if (attention.length === 0) return "";
  const items = attention
    .map(
      (entry) =>
        `<li>${DIGEST_ATTENTION_LABELS[entry.type][locale === "ru" ? "ru" : "en"]}: <b>${entry.count}</b></li>`,
    )
    .join("");
  return `<ul style="margin:16px 0 0 0;padding-left:20px;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">${items}</ul>`;
}

function digestAttentionText(
  attention: DigestAttentionCount[],
  locale: MailLocale,
): string {
  if (attention.length === 0) return "";
  const heading = locale === "ru" ? "Требует внимания:" : "Needs attention:";
  const items = attention.map(
    (entry) =>
      `- ${DIGEST_ATTENTION_LABELS[entry.type][locale === "ru" ? "ru" : "en"]}: ${entry.count}`,
  );
  return `\n\n${heading}\n${items.join("\n")}`;
}

/**
 * Due-date reminder (TASK-72): one letter per assignee listing their cards
 * due within the lead window. `{{count}}` and `{{tasks}}` (a pre-rendered
 * `<li>` list) are editable placeholders.
 */
export function dueReminderEmail(
  count: string | number,
  tasksHtml: string,
  locale: MailLocale,
): { subject: string; text: string; html: string } {
  const preRendered = count === "{{countLabel}}";
  const countLabel = preRendered
    ? "{{countLabel}}"
    : dueCountLabel(count, locale);
  if (locale === "ru") {
    const heading =
      Number(count) === 1
        ? "Задача с приближающимся сроком"
        : "Задачи с приближающимся сроком";
    return {
      subject: `${BRAND}: ${countLabel} с приближающимся сроком`,
      text: `${heading}:\n${htmlToText(tasksHtml)}`,
      html: shell(
        "Скоро срок",
        `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">${heading}:</p><ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">${tasksHtml}</ul>`,
      ),
    };
  }
  if (preRendered) {
    // Editable default: neutral “Due soon: N task(s)” wording through the
    // pre-rendered label, so filling `1` cannot say “1 tasks” or “Tasks”.
    return {
      subject: `${BRAND}: ${countLabel} due soon`,
      text: `Due soon: ${countLabel}\n${htmlToText(tasksHtml)}`,
      html: shell(
        "Due soon",
        `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">Due soon: <b>${countLabel}</b></p><ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">${tasksHtml}</ul>`,
      ),
    };
  }
  const heading = countForm(count, "Task", "Tasks");
  const intro = countForm(
    count,
    "Task with an approaching due date",
    "Tasks with an approaching due date",
  );
  return {
    subject: `${BRAND}: ${countLabel} due soon`,
    text: `${heading} due soon:\n${htmlToText(tasksHtml)}`,
    html: shell(
      heading === "Task" ? "Task due soon" : "Tasks due soon",
      `<p style="margin:0 0 8px 0;font-size:14px;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">${intro}:</p><ul style="margin:0;padding-left:20px;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">${tasksHtml}</ul>`,
    ),
  };
}

/* ------------------------------------------------------------------ *
 * INBOX-10 — invitation letters
 * ------------------------------------------------------------------ */

export interface InvitationEmailVars {
  /** Board title as stored; escaped for HTML and used raw in text. */
  board: string;
  /** Display name, then e-mail, then a localized fallback. */
  inviter: string;
  /** ADMIN | MEMBER | VIEWER (an unknown value is shown as-is). */
  role: string;
  /** Already-formatted VIEWER expiry; omitted when access does not expire. */
  expiresAt?: string;
  /** Absolute in-app link to `/inbox?tab=invitations` — never a token URL. */
  link: string;
}

const INVITATION_BODY_STYLE =
  "margin:0 0 10px 0;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;";

function invitationRoleLabel(role: string, ru: boolean): string {
  switch (role) {
    case "ADMIN":
      return ru ? "Администратор" : "Administrator";
    case "MEMBER":
      return ru ? "Участник" : "Member";
    case "VIEWER":
      return ru ? "Наблюдатель" : "Viewer";
    default:
      return role;
  }
}

/**
 * INBOX-10: the transactional invitation letter. It carries only the board,
 * the inviter, the role, an optional VIEWER expiry and the link to the
 * signed-in invitations tab — never an invite token, a tokenised acceptance
 * URL or board content. The address is contacted only when an existing,
 * verified account owns it (non-enumeration); the caller enforces that.
 */
export function invitationEmail(
  vars: InvitationEmailVars,
  locale: MailLocale,
): { subject: string; text: string; html: string } {
  const ru = locale === "ru";
  const inviter =
    vars.inviter.trim() === ""
      ? ru
        ? "Администратор доски"
        : "A board administrator"
      : vars.inviter;
  const role = invitationRoleLabel(vars.role, ru);
  // Only a VIEWER has a time budget. Ignore a stray TTL on any other role
  // here as well as at the caller, so the template can never print one.
  const expiry = vars.role === "VIEWER" ? (vars.expiresAt?.trim() ?? "") : "";
  const board = escapeHtml(vars.board);
  const inviterHtml = escapeHtml(inviter);
  const roleHtml = escapeHtml(role);
  const expiryHtml = escapeHtml(expiry);
  const link = escapeHtml(vars.link);
  const cta = ru ? "Открыть приглашения" : "Open invitations";
  const title = ru ? "Приглашение на доску" : "Board invitation";
  const subject = ru
    ? `${BRAND}: приглашение на доску «${vars.board}»`
    : `${BRAND}: you're invited to "${vars.board}"`;

  const text = ru
    ? [
        title,
        "",
        `${inviter} приглашает вас на доску «${vars.board}» с ролью «${role}».`,
        ...(expiry === ""
          ? []
          : [`Доступ наблюдателя действует до ${expiry}.`]),
        "",
        `Откройте приглашения, чтобы принять или отклонить: ${vars.link}`,
        "Если вы не ждали это приглашение, просто проигнорируйте письмо.",
      ].join("\n")
    : [
        title,
        "",
        `${inviter} invited you to the board "${vars.board}" with the role "${role}".`,
        ...(expiry === "" ? [] : [`Viewer access expires on ${expiry}.`]),
        "",
        `Open your invitations to accept or decline: ${vars.link}`,
        "If you were not expecting this invitation, you can ignore this message.",
      ].join("\n");

  const intro = ru
    ? `<b>${inviterHtml}</b> приглашает вас на доску <b>${board}</b> с ролью <b>${roleHtml}</b>.`
    : `<b>${inviterHtml}</b> invited you to the board <b>${board}</b> with the role <b>${roleHtml}</b>.`;
  const expiryLine =
    expiry === ""
      ? ""
      : `<p style="${INVITATION_BODY_STYLE}">${
          ru
            ? `Доступ наблюдателя действует до <b>${expiryHtml}</b>.`
            : `Viewer access expires on <b>${expiryHtml}</b>.`
        }</p>`;
  const closing = ru
    ? "Если вы не ждали это приглашение, просто проигнорируйте письмо."
    : "If you were not expecting this invitation, you can ignore this message.";

  return {
    subject,
    text,
    html: shell(
      title,
      `<p style="${INVITATION_BODY_STYLE}">${intro}</p>${expiryLine}
       <p style="${INVITATION_BODY_STYLE}"><a href="${link}" style="color:#2563eb;font-weight:600;">${cta}</a></p>
       <p style="${INVITATION_BODY_STYLE}">${closing}</p>`,
      locale,
    ),
  };
}

/* ------------------------------------------------------------------ *
 * TASK-166.9 — attention letters (approval / blocker / claim / quota)
 * ------------------------------------------------------------------ */

/** Stable template key of every attention event type. */
export const ATTENTION_EMAIL_TEMPLATE_KEYS: Record<
  AttentionNotificationType,
  string
> = {
  "approval.requested": "attention_approval_requested",
  "approval.decided": "attention_approval_decided",
  "approval.cancelled": "attention_approval_cancelled",
  "approval.consumed": "attention_approval_consumed",
  "approval.expired": "attention_approval_expired",
  "agent.blocked": "attention_agent_blocked",
  "agent.needs_human": "attention_agent_needs_human",
  "comment.mention": "attention_comment_mention",
  "card.assigned": "attention_card_assigned",
  "claim.expired": "attention_claim_expired",
  "quota.exceeded": "attention_quota_exceeded",
  "token.revoked": "attention_token_revoked",
};

export interface AttentionEmailVars {
  board?: string;
  card?: string;
  cardUrl?: string;
  summary?: string;
  /** English decision word: `approved` or `rejected`. */
  status?: string;
  risk?: string;
  action?: string;
  actor?: string;
  agent?: string;
  /** Pre-rendered card titles for an assignment letter (bounded list). */
  cards?: string;
  /** How many cards the assignment covers (singular/plural copy). */
  count?: number | string;
  comment?: string;
  limit?: string | number;
  current?: string | number;
  /** `board` or `plan` — the quota resource. */
  resource?: string;
  expiresAt?: string;
  /** AgentRun id for an applied approval (never a plan body). */
  runId?: string;
  /** API-token display name; never the plaintext token or its hash. */
  token?: string;
  /** Machine reason for a revocation (`revoked`, `password_changed`, …). */
  reason?: string;
}

const ATTENTION_BODY_STYLE =
  "margin:0 0 10px 0;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;";

function attentionLetterBase(
  title: string,
  subject: string,
  paragraphs: string[],
): { subject: string; text: string; html: string } {
  return {
    subject,
    text: [
      title,
      "",
      ...paragraphs.map((paragraph) => htmlToText(paragraph)),
    ].join("\n"),
    html: shell(
      title,
      paragraphs
        .map(
          (paragraph) => `<p style="${ATTENTION_BODY_STYLE}">${paragraph}</p>`,
        )
        .join(""),
    ),
  };
}

/**
 * One attention letter in the recipient's language. Approval/blocker/claim
 * copy names only the board, card, agent label and the approval summary —
 * never comment text or a token hash, so a forwarded letter cannot leak a
 * board the recipient lost access to.
 */
export function attentionEmail(
  type: AttentionNotificationType,
  vars: AttentionEmailVars,
  locale: MailLocale,
): { subject: string; text: string; html: string } {
  const ru = locale === "ru";
  // `attentionLetter` in this scope stamps the recipient language on the
  // shell, so every category gets `<html lang="…">` without repeating it in
  // each branch.
  const attentionLetter = (
    title: string,
    subject: string,
    paragraphs: string[],
  ) => {
    const letter = attentionLetterBase(title, subject, paragraphs);
    return {
      ...letter,
      // Subjects are headers, not HTML: a board named `A "B"` must not ship
      // `&quot;` in the mailbox list.
      subject: decodeHtmlEntities(letter.subject),
      html: letter.html.replace("<html>", `<html lang="${locale}">`),
    };
  };
  const board = escapeHtml(vars.board ?? "");
  const card = escapeHtml(vars.card ?? "");
  const summary = escapeHtml(vars.summary ?? "");
  const agent = escapeHtml(vars.agent ?? "");
  const actor = escapeHtml(vars.actor ?? "");
  const cards = escapeHtml(vars.cards ?? "");
  const cardHref = vars.cardUrl === undefined ? "" : escapeHtml(vars.cardUrl);
  const linkedCard =
    cardHref === "" ? `<b>${card}</b>` : `<a href="${cardHref}">${card}</a>`;
  const linkedAssignment =
    cardHref === "" ? cards : `<a href="${cardHref}">${cards}</a>`;
  const countValue = vars.count ?? 0;
  const countNumber = Number(countValue);
  const countLabel = Number.isFinite(countNumber)
    ? String(countNumber)
    : String(countValue);
  const oneCard = countNumber === 1;
  const risk = escapeHtml(vars.risk ?? "");
  const action = escapeHtml(vars.action ?? "");
  const expiresAt = escapeHtml(vars.expiresAt ?? "");
  const comment = escapeHtml(vars.comment ?? "");
  const limit = String(vars.limit ?? "");
  const current = String(vars.current ?? "");
  const runId = escapeHtml(vars.runId ?? "");
  const token = escapeHtml(vars.token ?? "");

  switch (type) {
    case "approval.requested":
      return ru
        ? attentionLetter(
            "Требуется подтверждение",
            `${BRAND}: требуется подтверждение на доске «${board}»`,
            [
              `Агент запросил подтверждение действия <b>${action}</b> на доске <b>${board}</b>.`,
              `План: ${summary}. Риск: <b>${risk}</b>. Действует до ${expiresAt}.`,
              "Откройте очередь подтверждений в браузере, чтобы одобрить или отклонить запрос. До решения ничего не применяется.",
            ],
          )
        : attentionLetter(
            "Approval needed",
            `${BRAND}: approval needed on "${board}"`,
            [
              `An agent requested approval for <b>${action}</b> on board <b>${board}</b>.`,
              `Plan: ${summary}. Risk: <b>${risk}</b>. Expires at ${expiresAt}.`,
              "Open the approval queue in the browser to approve or reject. Nothing is applied before your decision.",
            ],
          );
    case "approval.decided": {
      const approved = vars.status === "approved";
      const statusRu = approved ? "одобрен" : "отклонён";
      const statusEn = approved ? "approved" : "rejected";
      return ru
        ? attentionLetter(
            "Решение по запросу",
            `${BRAND}: запрос ${statusRu} на доске «${board}»`,
            [
              `Ваш запрос на действие <b>${action}</b> на доске <b>${board}</b> ${statusRu}.`,
              `План: ${summary}.`,
              ...(comment !== "" ? [`Комментарий: ${comment}`] : []),
            ],
          )
        : attentionLetter(
            "Approval decision",
            `${BRAND}: approval ${statusEn} on "${board}"`,
            [
              `Your request for <b>${action}</b> on board <b>${board}</b> was <b>${statusEn}</b>.`,
              `Plan: ${summary}.`,
              ...(comment !== "" ? [`Comment: ${comment}`] : []),
            ],
          );
    }
    case "approval.cancelled":
      return ru
        ? attentionLetter(
            "Запрос отменён",
            `${BRAND}: запрос отменён на доске «${board}»`,
            [
              `Запрос на действие <b>${action}</b> на доске <b>${board}</b> отменён.`,
              `План: ${summary}. Ничего не применено.`,
            ],
          )
        : attentionLetter(
            "Approval cancelled",
            `${BRAND}: approval cancelled on "${board}"`,
            [
              `The request for <b>${action}</b> on board <b>${board}</b> was cancelled.`,
              `Plan: ${summary}. Nothing was applied.`,
            ],
          );
    case "approval.consumed": {
      const appliedRu = `Одобренное действие <b>${action}</b> на доске <b>${board}</b> применено.`;
      const appliedEn = `The approved action <b>${action}</b> on board <b>${board}</b> was applied.`;
      return ru
        ? attentionLetter(
            "Запрос применён",
            `${BRAND}: запрос применён на доске «${board}»`,
            [
              appliedRu,
              ...(runId !== "" ? [`Запуск: ${runId}.`] : []),
              "Ничего делать не нужно; запрос использован один раз.",
            ],
          )
        : attentionLetter(
            "Approval applied",
            `${BRAND}: approval applied on "${board}"`,
            [
              appliedEn,
              ...(runId !== "" ? [`Run: ${runId}.`] : []),
              "No action is needed; the request was consumed once.",
            ],
          );
    }
    case "approval.expired":
      return ru
        ? attentionLetter(
            "Запрос истёк",
            `${BRAND}: запрос истёк на доске «${board}»`,
            [
              `Срок запроса на действие <b>${action}</b> на доске <b>${board}</b> истёк.`,
              `План: ${summary}. Ничего не применено; при необходимости создайте новый запрос.`,
            ],
          )
        : attentionLetter(
            "Approval expired",
            `${BRAND}: approval expired on "${board}"`,
            [
              `The request for <b>${action}</b> on board <b>${board}</b> expired.`,
              `Plan: ${summary}. Nothing was applied; create a new request if the action is still needed.`,
            ],
          );
    case "agent.blocked":
      return ru
        ? attentionLetter(
            "Агент заблокирован",
            `${BRAND}: агент заблокирован на доске «${board}»`,
            [
              `Агент <b>${agent}</b> сообщил о блокере на карточке ${linkedCard} на доске <b>${board}</b>.`,
              "Откройте доску и комментарий агента, чтобы разблокировать работу.",
            ],
          )
        : attentionLetter(
            "Agent blocked",
            `${BRAND}: agent blocked on "${board}"`,
            [
              `Agent <b>${agent}</b> reported a blocker on card ${linkedCard} on board <b>${board}</b>.`,
              "Open the board and the agent's comment to unblock the work.",
            ],
          );
    case "agent.needs_human":
      return ru
        ? attentionLetter(
            "Агенту нужен человек",
            `${BRAND}: агенту нужен человек на доске «${board}»`,
            [
              `Агент <b>${agent}</b> передал карточку ${linkedCard} на доске <b>${board}</b> человеку.`,
              "Откройте доску и комментарий-передачу, чтобы продолжить.",
            ],
          )
        : attentionLetter(
            "A human is needed",
            `${BRAND}: a human is needed on "${board}"`,
            [
              `Agent <b>${agent}</b> handed card ${linkedCard} on board <b>${board}</b> to a human.`,
              "Open the board and the handoff comment to continue.",
            ],
          );
    case "comment.mention": {
      const who =
        actor === "" ? (ru ? "Участник доски" : "A board member") : actor;
      return ru
        ? attentionLetter(
            "Вас упомянули",
            `${BRAND}: вас упомянули на доске «${board}»`,
            [
              `${who} упомянул(а) вас в комментарии к карточке ${linkedCard} на доске <b>${board}</b>.`,
              "Откройте карточку, чтобы ответить в обсуждении.",
            ],
          )
        : attentionLetter(
            "You were mentioned",
            `${BRAND}: you were mentioned on "${board}"`,
            [
              `${who} mentioned you in a comment on card ${linkedCard} on board <b>${board}</b>.`,
              "Open the card to reply in the discussion.",
            ],
          );
    }
    case "card.assigned": {
      const who =
        actor === "" ? (ru ? "Участник доски" : "A board member") : actor;
      return ru
        ? attentionLetter(
            "Новое назначение",
            `${BRAND}: новое назначение на доске «${board}»`,
            oneCard
              ? [
                  `${who} назначил(а) вам карточку на доске <b>${board}</b>: ${linkedAssignment}.`,
                  "Откройте карточку, чтобы посмотреть детали.",
                ]
              : [
                  `${who} назначил(а) вам новые карточки (<b>${countLabel}</b>) на доске <b>${board}</b>: ${cards}.`,
                  "Откройте доску, чтобы посмотреть детали.",
                ],
          )
        : attentionLetter(
            "New card assignment",
            `${BRAND}: new card assignment on "${board}"`,
            oneCard
              ? [
                  `${who} assigned you a card on board <b>${board}</b>: ${linkedAssignment}.`,
                  "Open the card to see the details.",
                ]
              : [
                  `${who} assigned you <b>${countLabel}</b> cards on board <b>${board}</b>: ${cards}.`,
                  "Open the board to see the details.",
                ],
          );
    }
    case "claim.expired":
      return ru
        ? attentionLetter(
            "Захват карточки истёк",
            `${BRAND}: захват карточки истёк на доске «${board}»`,
            [
              `Захват карточки ${linkedCard} агентом <b>${agent}</b> истёк; карточка снова свободна.`,
              "Если работа ещё идёт, назначьте карточку или захватите её заново.",
            ],
          )
        : attentionLetter(
            "Card claim expired",
            `${BRAND}: card claim expired on "${board}"`,
            [
              `The claim on card ${linkedCard} held by agent <b>${agent}</b> expired; the card is free again.`,
              "If the work is still in progress, assign or claim the card again.",
            ],
          );
    case "token.revoked":
      return ru
        ? attentionLetter("API-ключ отозван", `${BRAND}: API-ключ отозван`, [
            `API-ключ <b>${token}</b> отозван.`,
            "Его агентские сессии отменены, а захваты карточек освобождены.",
            "Если это сделали не вы — смените пароль и проверьте активные ключи.",
          ])
        : attentionLetter("API key revoked", `${BRAND}: API key revoked`, [
            `The API key <b>${token}</b> was revoked.`,
            "Its agent sessions were cancelled and its card claims were released.",
            "If this was not you, change your password and review the active keys.",
          ]);
    case "quota.exceeded": {
      const plan = vars.resource === "plan";
      return ru
        ? attentionLetter(
            plan ? "Лимит плана достигнут" : "Лимит достигнут",
            plan
              ? `${BRAND}: лимит плана достигнут`
              : `${BRAND}: лимит досок достигнут`,
            plan
              ? [
                  `План превышает лимит доски <b>${limit}</b> (сейчас ${current}).`,
                  "Сократите план и повторите. Изменение не было применено.",
                ]
              : [
                  `Достигнут лимит <b>${limit}</b> досок (сейчас ${current}).`,
                  "Архивируйте или удалите доску, прежде чем создавать новую. Изменение не было применено.",
                ],
          )
        : attentionLetter(
            plan ? "Plan limit reached" : "Limit reached",
            plan
              ? `${BRAND}: plan limit reached`
              : `${BRAND}: board limit reached`,
            plan
              ? [
                  `The plan exceeds the board limit of <b>${limit}</b> (currently ${current}).`,
                  "Reduce the plan and retry. The change was not applied.",
                ]
              : [
                  `The account limit of <b>${limit}</b> board(s) is reached (currently ${current}).`,
                  "Archive or delete a board before creating another one. The change was not applied.",
                ],
          );
    }
  }
}

/**
 * TASK-177.12 in-app mention body. The attention letter deliberately omits
 * the comment text (forwarding/leak contract); the authenticated inbox row
 * still gets the actor, card, board and a short excerpt.
 */
export function mentionInboxBody(
  vars: { board: string; card: string; actor: string | null; excerpt: string },
  locale: MailLocale,
): string {
  const ru = locale === "ru";
  const who = vars.actor?.trim() || (ru ? "Участник доски" : "A board member");
  const lines = ru
    ? [
        `${who} упомянул(а) вас в комментарии к карточке «${vars.card}» на доске «${vars.board}».`,
        ...(vars.excerpt === "" ? [] : [`«${vars.excerpt}»`]),
        "Откройте карточку, чтобы ответить в обсуждении.",
      ]
    : [
        `${who} mentioned you in a comment on card “${vars.card}” on board “${vars.board}”.`,
        ...(vars.excerpt === "" ? [] : [`“${vars.excerpt}”`]),
        "Open the card to reply in the discussion.",
      ];
  return lines.join("\n\n");
}

/** Decode the HTML entities the letter builders emit into visible text. */
export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** One attention template default, with its editable placeholder list. */
function attentionDefault(
  type: AttentionNotificationType,
  vars: AttentionEmailVars,
  placeholders: string[],
): EmailTemplateDefault {
  const letter = attentionEmail(type, vars, "en");
  return {
    subject: letter.subject,
    bodyHtml: letter.html,
    placeholders,
  };
}

/**
 * Bilingual announcement letter: one language per recipient, chosen by
 * `User.locale` and the announcement translations. When the recipient's
 * language is missing, the original text is sent with a localized notice in
 * both the subject and the body rather than silently switching languages.
 *
 * This is intentionally not an editable `EmailTemplate`: it carries dynamic
 * per-recipient content and the fallback contract. Locale-aware custom
 * templates are a phase-2 item.
 */
export function announcementEmail(input: {
  title: string;
  body: string;
  contentLocale: MailLocale | null;
  recipientLocale: MailLocale;
  isFallback: boolean;
}): { subject: string; text: string; html: string } {
  const { recipientLocale, contentLocale, isFallback } = input;
  // Header injection defence: a title is single-line by contract.
  const title = input.title.replace(/[\r\n]+/g, " ").trim();
  const notice = isFallback
    ? announcementFallbackNotice(recipientLocale, contentLocale)
    : null;
  const subjectPrefix =
    isFallback && contentLocale !== null
      ? announcementFallbackSubjectPrefix(recipientLocale, contentLocale)
      : "";
  const text = [
    title,
    "",
    input.body,
    ...(notice === null ? [] : ["", notice]),
  ].join("\n");
  const bodyHtml = input.body
    .split("\n")
    .map((line) =>
      line.length === 0
        ? `<p style="margin:0 0 10px 0;">&nbsp;</p>`
        : `<p style="margin:0 0 10px 0;font-size:14px;line-height:1.6;color:#3f3f46;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">${escapeHtml(line)}</p>`,
    )
    .join("");
  const noticeHtml =
    notice === null
      ? ""
      : `<div lang="${recipientLocale}" style="margin:0 0 14px 0;padding:10px 12px;border:1px solid #bfdbfe;border-radius:8px;background:#eff6ff;color:#1e40af;font-size:13px;line-height:1.5;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">${escapeHtml(notice)}</div>`;
  return {
    subject: `${subjectPrefix}${title}`,
    text,
    html: shell(
      escapeHtml(title),
      `<div${contentLocale ? ` lang="${contentLocale}"` : ""}>${noticeHtml}${bodyHtml}</div>`,
      contentLocale ?? undefined,
    ),
  };
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** One editable template: the letter with `{{placeholder}}` tokens intact. */
export interface EmailTemplateDefault {
  subject: string;
  bodyHtml: string;
  /** Placeholder names usable inside `subject` / `bodyHtml`. */
  placeholders: string[];
}

const verificationDefault = verificationCodeEmail(
  "{{code}}",
  "{{minutes}}",
  "en",
);
const changeCodeDefault = emailChangeCodeEmail("{{code}}", "{{minutes}}", "en");
const changedNoticeDefault = emailChangedNoticeEmail("{{email}}", "en");
const digestDefault = digestEmail(
  "{{board}}",
  "{{countLabel}}",
  "{{hours}}",
  "en",
  "{{attention}}",
);
const dueReminderDefault = dueReminderEmail(
  "{{countLabel}}",
  "{{tasks}}",
  "en",
);
const approvalRequestedDefault = attentionDefault(
  "approval.requested",
  {
    board: "{{board}}",
    summary: "{{summary}}",
    risk: "{{risk}}",
    action: "{{action}}",
    expiresAt: "{{expiresAt}}",
  },
  ["board", "summary", "risk", "action", "expiresAt"],
);
const approvalDecidedDefault = attentionDefault(
  "approval.decided",
  {
    board: "{{board}}",
    summary: "{{summary}}",
    status: "{{status}}",
    action: "{{action}}",
    comment: "{{comment}}",
  },
  ["board", "summary", "status", "action", "comment"],
);
const approvalCancelledDefault = attentionDefault(
  "approval.cancelled",
  {
    board: "{{board}}",
    summary: "{{summary}}",
    action: "{{action}}",
  },
  ["board", "summary", "action"],
);
const approvalConsumedDefault = attentionDefault(
  "approval.consumed",
  {
    board: "{{board}}",
    summary: "{{summary}}",
    action: "{{action}}",
    runId: "{{runId}}",
  },
  ["board", "summary", "action", "runId"],
);
const approvalExpiredDefault = attentionDefault(
  "approval.expired",
  {
    board: "{{board}}",
    summary: "{{summary}}",
    action: "{{action}}",
  },
  ["board", "summary", "action"],
);
const agentBlockedDefault = attentionDefault(
  "agent.blocked",
  { board: "{{board}}", card: "{{card}}", agent: "{{agent}}" },
  ["board", "card", "agent"],
);
const agentNeedsHumanDefault = attentionDefault(
  "agent.needs_human",
  { board: "{{board}}", card: "{{card}}", agent: "{{agent}}" },
  ["board", "card", "agent"],
);
const commentMentionDefault = attentionDefault(
  "comment.mention",
  {
    board: "{{board}}",
    card: "{{card}}",
    cardUrl: "{{cardUrl}}",
    actor: "{{actor}}",
  },
  ["board", "card", "cardUrl", "actor"],
);
/**
 * Editable default for an assignment letter. Deliberately neutral: the editor
 * previews it with `{{count}}` unresolved, so singular/plural branching here
 * would render “1 cards” once an operator saves the default unchanged.
 */
const cardAssignedDefault = (() => {
  const letter = attentionLetterBase(
    "New card assignment",
    `${BRAND}: new card assignment on "{{board}}"`,
    [
      "Card assignment on board <b>{{board}}</b>: {{cards}}.",
      "Open the card or board in Janosik to see the details.",
    ],
  );
  return {
    subject: letter.subject,
    bodyHtml: letter.html.replace("<html>", '<html lang="en">'),
    placeholders: ["board", "cards", "actor"],
  };
})();
const claimExpiredDefault = attentionDefault(
  "claim.expired",
  { board: "{{board}}", card: "{{card}}", agent: "{{agent}}" },
  ["board", "card", "agent"],
);
const quotaExceededDefault = attentionDefault(
  "quota.exceeded",
  { limit: "{{limit}}", current: "{{current}}", resource: "{{resource}}" },
  ["limit", "current", "resource"],
);
const tokenRevokedDefault = attentionDefault(
  "token.revoked",
  { token: "{{token}}" },
  ["token"],
);

/** The built-in letters as editable templates, keyed by template key. */
export const EMAIL_TEMPLATE_DEFAULTS: Record<string, EmailTemplateDefault> = {
  verification_code: {
    subject: verificationDefault.subject,
    bodyHtml: verificationDefault.html,
    placeholders: ["code", "minutes"],
  },
  email_change_code: {
    subject: changeCodeDefault.subject,
    bodyHtml: changeCodeDefault.html,
    placeholders: ["code", "minutes"],
  },
  email_changed_notice: {
    subject: changedNoticeDefault.subject,
    bodyHtml: changedNoticeDefault.html,
    placeholders: ["email"],
  },
  digest: {
    subject: digestDefault.subject,
    bodyHtml: digestDefault.html,
    placeholders: ["board", "countLabel", "hours", "attention"],
  },
  due_reminder: {
    subject: dueReminderDefault.subject,
    bodyHtml: dueReminderDefault.html,
    placeholders: ["countLabel", "tasks"],
  },
  attention_approval_requested: approvalRequestedDefault,
  attention_approval_decided: approvalDecidedDefault,
  attention_approval_cancelled: approvalCancelledDefault,
  attention_approval_consumed: approvalConsumedDefault,
  attention_approval_expired: approvalExpiredDefault,
  attention_agent_blocked: agentBlockedDefault,
  attention_agent_needs_human: agentNeedsHumanDefault,
  attention_comment_mention: commentMentionDefault,
  attention_card_assigned: cardAssignedDefault,
  attention_claim_expired: claimExpiredDefault,
  attention_quota_exceeded: quotaExceededDefault,
  attention_token_revoked: tokenRevokedDefault,
};

/** `{{name}}` → value; unknown placeholders are left intact. */
export function fillTemplate(
  template: string,
  vars: Record<string, string | number>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name)
      ? String(vars[name])
      : match,
  );
}

/** `href` from a raw `<a …>` tag, without trusting/reconstructing the tag. */
function hrefAttribute(tag: string): string | null {
  const match = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(
    tag,
  );
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

/**
 * Decode one text segment and drop markup that escaped user text revealed.
 * This keeps the old guarantee that `&lt;b&gt;` does not become markup, while
 * the caller scans the *raw* HTML for tags: only literal template anchors are
 * trusted links, an escaped `<a href>` stays text and contributes no URL.
 */
function plainTextSegment(raw: string): string {
  const decoded = decodeHtmlEntities(raw);
  let text = "";
  let index = 0;
  while (index < decoded.length) {
    const open = decoded.indexOf("<", index);
    if (open === -1) {
      text += decoded.slice(index);
      break;
    }
    text += decoded.slice(index, open);
    const close = decoded.indexOf(">", open + 1);
    if (close === -1) {
      text += decoded.slice(open);
      break;
    }
    index = close + 1;
  }
  return text;
}

/** A readable plain-text alternative from the HTML body. */
export function htmlToText(html: string): string {
  // Scan the raw HTML: tags in user text are escaped by the caller, so only a
  // literal template anchor becomes a trusted link. Each text segment is
  // decoded and stripped afterwards, so an escaped anchor cannot masquerade
  // as a link or displace a real card URL.
  const source = html;
  let text = "";
  let index = 0;
  const links: string[] = [];
  while (index < source.length) {
    const open = source.indexOf("<", index);
    if (open === -1) {
      text += plainTextSegment(source.slice(index));
      break;
    }
    text += plainTextSegment(source.slice(index, open));
    const close = source.indexOf(">", open + 1);
    if (close === -1) {
      // An unterminated `<` is ordinary text, not a tag.
      text += plainTextSegment(source.slice(open));
      break;
    }
    const rawTag = source.slice(open + 1, close).trim();
    const tag = rawTag.toLowerCase();
    if (tag === "br" || tag === "br/") {
      text += "\n";
    } else if (tag === "/p") {
      text += "\n\n";
    } else if (tag === "li") {
      if (text !== "" && !text.endsWith("\n")) text += "\n";
    } else if (tag === "/li") {
      if (!text.endsWith("\n")) text += "\n";
    } else if (
      tag === "a" ||
      tag.startsWith("a ") ||
      tag.startsWith("a\t") ||
      tag.startsWith("a\n")
    ) {
      const href = hrefAttribute(rawTag);
      links.push(href === null ? "" : decodeHtmlEntities(href));
    } else if (tag === "/a") {
      const href = links.pop();
      // Keep the destination in the plain-text alternative; a label alone
      // makes a due reminder's links unusable in a text-only mail client.
      if (href !== undefined && href !== "" && !text.trimEnd().endsWith(href)) {
        text += ` (${href})`;
      }
    } else if (
      tag === "style" ||
      tag.startsWith("style ") ||
      tag.startsWith("style\t") ||
      tag.startsWith("style\n")
    ) {
      const end = source.indexOf("</style", close + 1);
      if (end === -1) break;
      const endClose = source.indexOf(">", end + 1);
      if (endClose === -1) break;
      index = endClose + 1;
      continue;
    }
    index = close + 1;
  }
  return text.trim();
}
