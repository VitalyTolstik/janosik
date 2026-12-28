import { clientFetch, readBody, failureCode } from "@/utils/client-transport";
import { localTransport } from "@/utils/transport-readiness";
import type { BoardExtensionRequest } from "@/extensions/contract";
import { isExtensionKey } from "@/extensions/slots";
import { supportRequestId } from "@janosik/shared";
import type {
  ActivityFeedPage,
  ApiErrorEnvelope,
  AgentSessionDto,
  AgentStopAllPauseDto,
  AgentsOverviewQuery,
  AgentsOverviewResponse,
  AnnouncementDismissResponse,
  AnnouncementDto,
  ApprovalDecisionRequest,
  ApprovalListQuery,
  ApprovalRequestDto,
  AttachmentDto,
  AuthConfigResponse,
  AuthMeResponseDto,
  AuthOAuthProvidersResponse,
  AuthResponseDto,
  AuthUserDto,
  BoardAgentPauseDto,
  BoardAgentPolicyStateDto,
  BoardAggregate,
  BoardCardDetailDto,
  BoardCardDetailsDto,
  BoardCardPageDto,
  BoardCardSearchResult,
  BoardEpicDetailDto,
  BoardReadSummaryDto,
  BoardEnvelope,
  BoardInvitationDto,
  AttentionNotificationDto,
  AttentionNotificationPage,
  AttentionNotificationReadAllRequest,
  AttentionNotificationReadAllResponse,
  BoardMemberDto,
  BoardPendingInvitationDto,
  BoardShareDto,
  BoardStarterLocale,
  BoardSummary,
  BoardTemplateSelection,
  BrowserSection,
  CommandBatchRequest,
  CommandBatchResponse,
  CommandRequest,
  CommandResponse,
  CommentDto,
  CommentKind,
  CommentPage,
  CommentRevisionPage,
  CreateShareRequest,
  CreateUserTokenRequest,
  CreateUserTokenResponse,
  DeletedBoardItemDto,
  DeletedBoardItemsDto,
  DeletedItemType,
  DeleteAccountRequest,
  DeleteAccountResponse,
  EndAgentSessionRequest,
  InviteMemberRequest,
  LabelAssignment,
  NotificationCategoryFilter,
  NotificationSettingsDto,
  RegistrationChallengeResponse,
  RegistrationConfirmedResponse,
  RequestAccountDeletionCodeRequest,
  RequestAccountDeletionCodeResponse,
  RevertPreviewDto,
  RevertRunRequest,
  RunDetailDto,
  RunListQuery,
  RunSummaryDto,
  UpdateBoardAgentPolicyRequest,
  UpdateCommentRequest,
  UpdateMemberRequest,
  UpdateNotificationSettingsRequest,
  UpdateProfileRequest,
  UpdateShareRequest,
  UpdateUserTokenRequest,
  UserDataExportDto,
  UserTokenDto,
  WorkspaceReferenceMatch,
  WorkspaceSearchResult,
} from "@janosik/shared";
import {
  COMMAND_BATCH_MAX,
  DEFAULT_COMMENT_KIND,
  MAX_IMPORT_BYTES,
  normalizeDocsBaseUrl,
  QUOTA_HEADER,
  readQuotaDetails,
} from "@janosik/shared";
import { createId } from "@/utils/id";

/**
 * Typed API client for the NestJS backend (§7.4, TASK-29).
 *
 * - The access token lives in memory only; the refresh token rides the
 *   httpOnly cookie, so a page reload restores the session through
 *   `POST /auth/refresh` (single-flight: parallel 401s wait for one shared
 *   refresh and then retry their call exactly once, and the rotation is
 *   serialized across tabs through the Web Locks API — two tabs rotating
 *   the same cookie concurrently present an already-revoked token to the
 *   server, whose reuse detection then revokes every session of the user).
 * - A dead session (rotation/reuse, expired cookie) clears the token and
 *   fires `onAuthLost`, which the auth provider turns into the login screen.
 * - Network failures are `ApiError` with `status: 0` (`offline`), so the
 *   sync layer can tell "no network, nothing saved" from a server refusal.
 *
 * Server mode is off in the unit-test environment unless a test opts in by
 * stubbing `VITE_API_URL`; production and dev builds always talk to the API
 * (relative `/api/v1`, proxied by nginx in production and by Vite in dev).
 */

/**
 * Browser keepalive bodies cap out around 64 KB; stay well under it so a
 * large command is sent without `keepalive` instead of being rejected
 * synchronously (TASK-86).
 */
const KEEPALIVE_MAX_BYTES = 32 * 1024;

/** Error thrown for any non-2xx answer, a transport failure, or bad JSON. */
export class ApiError extends Error {
  constructor(
    /** HTTP status, or `0` when the request never reached the server. */
    readonly status: number,
    /** Parsed error body (NestJS envelope, `{conflict, currentVersion}`, …). */
    readonly body: unknown,
    message?: string,
    /**
     * The request never left the client (a synchronous construction error,
     * e.g. a keepalive body over the browser's size cap) — distinct from a
     * transport failure, so the sync layer does not mislabel it "offline"
     * (TASK-86).
     */
    readonly clientSide = false,
    private readonly responseRequestId?: string | null,
    readonly quotaRefused = false,
  ) {
    super(message ?? ApiError.describe(status, body));
    this.name = "ApiError";
  }

  /** True when the request failed before any HTTP answer (offline). */
  get offline(): boolean {
    return this.status === 0 && !this.clientSide;
  }

  get quota() {
    const body = this.body as Partial<ApiErrorEnvelope> | null;
    return readQuotaDetails(body?.details?.quota);
  }

  get maintenance(): boolean {
    const envelope = this.body as Partial<ApiErrorEnvelope> | null;
    return (
      this.status === 503 &&
      this.code === "service_unavailable" &&
      envelope?.details?.reason === "maintenance"
    );
  }

  get maintenanceNotice(): string | undefined {
    if (!this.maintenance) return undefined;
    const body = this.body as Partial<ApiErrorEnvelope> | null;
    const notice = body?.details?.notice;
    return typeof notice === "string" ? notice.trim() || undefined : undefined;
  }

  /** `409` conflict category, when the server named one. */
  get conflict(): "version" | "wip" | "id" | "workflow" | undefined {
    const body = this.body as { conflict?: unknown } | null;
    return body?.conflict === "version" ||
      body?.conflict === "wip" ||
      body?.conflict === "id" ||
      body?.conflict === "workflow"
      ? body.conflict
      : undefined;
  }

  /**
   * Machine-readable error code, when the server named one
   * (`scope_denied`, `board_write_timeout`, `idempotency_conflict`, …).
   */
  get code(): string | undefined {
    const body = this.body as { code?: unknown } | null;
    return typeof body?.code === "string" ? body.code : undefined;
  }

  /** TASK-166.4: whether the same request may be retried unchanged. */
  get retryable(): boolean | undefined {
    const body = this.body as { retryable?: unknown } | null;
    return typeof body?.retryable === "boolean" ? body.retryable : undefined;
  }

  /** TASK-166.4: correlation id shared with `X-Request-Id` and the server log. */
  get requestId(): string | undefined {
    const body = this.body as { requestId?: unknown } | null;
    return (
      supportRequestId(this.responseRequestId) ??
      supportRequestId(body?.requestId)
    );
  }

  /** TASK-166.4: the server's current version on a conflict, when supplied. */
  get currentVersion(): number | null | undefined {
    const body = this.body as { currentVersion?: unknown } | null;
    return typeof body?.currentVersion === "number" ||
      body?.currentVersion === null
      ? body.currentVersion
      : undefined;
  }

  /** `400 {field}` — the exact command field the strict validator rejected. */
  get field(): string | undefined {
    const body = this.body as { field?: unknown } | null;
    return typeof body?.field === "string" ? body.field : undefined;
  }

  /** Human-readable server message, unwrapping the NestJS `message` array. */
  get messageText(): string {
    const body = this.body as { message?: unknown } | null;
    const message = body?.message;
    if (typeof message === "string") return message;
    if (Array.isArray(message) && typeof message[0] === "string") {
      return message[0];
    }
    return this.message;
  }

  private static describe(status: number, body: unknown): string {
    if (status === 0) return "Network request failed";
    const message = (body as { message?: unknown } | null)?.message;
    if (typeof message === "string") return `API ${status}: ${message}`;
    return `API request failed with status ${status}`;
  }
}

/** Injectable dependencies — tests pass a fake fetch, the app uses defaults. */
export interface ApiClientOptions {
  /** Absolute or relative API root; defaults to `apiBaseUrl()`. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

interface RequestInitLike {
  /** Revalidate a scoped read before a 401 refresh and before retrying it. */
  assertCurrent?: () => void;
  /** Opaque operation identity, kept off the wire. */
  operation?: object;
  section?: BrowserSection;
  method?: string;
  body?: unknown;
  /**
   * Multipart body (TASK-47 uploads) — sent as-is; the browser sets the
   * `Content-Type` boundary, so no header is added here.
   */
  form?: FormData;
  /** Extra request headers (`Idempotency-Key`, TASK-180.2 M17). */
  headers?: Record<string, string>;
  /** Attach the access token (and retry once after a refresh on 401). */
  auth?: boolean;
  /**
   * Let the browser finish this request even if the page unloads right
   * after it was sent (`fetch` keepalive). Used for board commands: a
   * reload/close is expected behaviour, and a command already accepted by
   * the queue must not die in flight.
   */
  keepalive?: boolean;
}

/** Is the app wired to a backend? (Off in unit tests unless stubbed.) */
export function isApiEnabled(): boolean {
  return (
    import.meta.env.VITE_API_URL !== undefined ||
    import.meta.env.MODE !== "test"
  );
}

/** API root for the current build (`/api/v1` unless explicitly overridden). */
export function apiBaseUrl(): string {
  return import.meta.env.VITE_API_URL ?? "/api/v1";
}

/** Web Locks name: one auth mutation at a time per browser profile. */
export const REFRESH_LOCK = "janosik:auth-refresh";
const PENDING_LOGOUT = "janosik:pending-logout";
function setPendingLogout(value: boolean): void {
  try {
    if (value) localStorage.setItem(PENDING_LOGOUT, "1");
    else localStorage.removeItem(PENDING_LOGOUT);
  } catch {
    /* storage unavailable */
  }
}
export function hasPendingLogout(): boolean {
  try {
    return localStorage.getItem(PENDING_LOGOUT) === "1";
  } catch {
    return false;
  }
}

/**
 * Run `task` under a cross-tab lock when the browser has the Web Locks API.
 *
 * `refreshPromise` only dedupes within one tab, but the refresh cookie is
 * shared by every tab of the profile: two tabs refreshing at the same time
 * both present the same token, one rotation wins, and the loser is treated
 * as token theft — the server revokes **all** sessions of the user. In live
 * testing (2026-09-17) that is exactly what happened: two refresh calls
 * presenting the same token within the same instant, then "all sessions
 * revoked". The tab that waited refreshes afterwards with the cookie the
 * winner just rotated in, which is a normal rotation. Browsers without the
 * API keep the old single-tab behaviour (the in-tab promise still
 * serializes).
 */
let fallbackAuthQueue: Promise<void> = Promise.resolve();

/**
 * The one cross-tab lock for every auth mutation: refresh, login, register,
 * logout and email confirmation. They must not overlap — a refresh that
 * lands after logout would re-apply a `Set-Cookie` the logout just cleared,
 * and a refresh that lands after a login for another account would replace
 * the new session's cookie. Without Web Locks the in-tab queue provides the
 * same ordering.
 */
async function withInteractiveAuthLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) {
    const result = fallbackAuthQueue.then(task, task);
    fallbackAuthQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  return locks.request(REFRESH_LOCK, task);
}

async function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  return withInteractiveAuthLock(task);
}

/**
 * Why the last boot refresh produced no session. `anonymous` is a normal
 * "no cookie/expired session" answer (401/403); `offline` and `server` are
 * failures that must not be presented as a signed-out user.
 */
export type RefreshFailureReason =
  "anonymous" | "offline" | "server" | "rateLimited";

export type DeletedDesktopBoard = Omit<DeletedBoardItemDto, "type"> & {
  type: "boards";
  revision: number;
  restorable: boolean;
};

export class ApiClient {
  private accessToken: string | null = null;
  private refreshPromise: Promise<AuthResponseDto | null> | null = null;
  private refreshFailure: RefreshFailureReason | null = null;
  private refreshRequestId?: string;
  /**
   * Bumped whenever a session is established or dropped (login/register/
   * logout/clear). A refresh that started before the bump is stale and must
   * not write its outcome into the client: a slow boot refresh answering
   * 401 just after a successful login would otherwise wipe the fresh token
   * and bounce the user back to the login screen.
   */
  private sessionEpoch = 0;
  private tokenUserId?: string;
  // Bounded by count and lifetime of this session. A resent command may be
  // reconstructed from the queue, so object identity alone is insufficient.
  private readonly commandOperations = new Map<string, object>();
  private commandEpoch = 0;

  private commandOperation(boardId: string, commandId: string): object {
    if (this.commandEpoch !== this.sessionEpoch) {
      this.commandOperations.clear();
      this.commandEpoch = this.sessionEpoch;
    }
    const key = JSON.stringify([boardId, commandId]);
    const prior = this.commandOperations.get(key);
    if (prior) return prior;
    const token = {};
    if (this.commandOperations.size >= 64) {
      const oldest = this.commandOperations.keys().next().value;
      if (oldest !== undefined) this.commandOperations.delete(oldest);
    }
    this.commandOperations.set(key, token);
    return token;
  }
  /**
   * True while a master "view as" session is active (TASK-85). A refresh
   * would send the *master's* httpOnly cookie and silently upgrade the tab
   * to the master session, so refresh is refused and a 401 ends the view-as
   * session instead.
   */
  private impersonating = false;
  /** Called once when a session cannot be restored — the app shows login. */
  onAuthLost: (() => void) | null = null;
  /** Per-card live attachment total from the last list (L20). */
  private readonly attachmentTotals = new Map<string, number>();

  constructor(private readonly options: ApiClientOptions = {}) {}

  getAccessToken(): string | null {
    return this.accessToken;
  }

  /** Refresh can rotate the token in place, or restore a different account. */
  captureSession(userId: string): () => boolean {
    const epoch = this.sessionEpoch;
    return () =>
      epoch === this.sessionEpoch &&
      (this.tokenUserId === undefined || this.tokenUserId === userId);
  }

  /** Bind a read-only panel to one verified visit and authentication session. */
  bindBoardExtension(
    key: `x-${string}`,
    boardId: string,
    userId: string,
    isCurrent: () => boolean,
  ) {
    const sameSession = this.captureSession(userId);
    const assertCurrent = () => {
      if (!sameSession() || !isCurrent()) throw new ApiError(403, null);
    };
    return async (input: BoardExtensionRequest): Promise<unknown> => {
      const { scope, path, cardId } = input;
      if (
        !isExtensionKey(key) ||
        !boardId ||
        boardId === "." ||
        boardId === ".." ||
        typeof path !== "string" ||
        !/^[a-z0-9][a-z0-9-]*$/.test(path) ||
        (scope !== "account" && scope !== "board") ||
        (cardId !== undefined &&
          (scope !== "board" || typeof cardId !== "string" || !cardId)) ||
        Object.keys(input).some(
          (field) =>
            field !== "scope" && field !== "path" && field !== "cardId",
        )
      )
        throw new TypeError("Invalid board extension request");
      const prefix =
        scope === "board" ? `/boards/${encodeURIComponent(boardId)}` : "";
      const query = cardId ? `?cardId=${encodeURIComponent(cardId)}` : "";
      assertCurrent();
      if (!this.accessToken) throw new ApiError(401, null);
      try {
        return await this.request(
          `/extensions/${key}${prefix}/${path}${query}`,
          { assertCurrent },
        );
      } finally {
        // Discard both success and error payloads from a superseded visit.
        assertCurrent();
      }
    };
  }

  /** Mark this client as a view-as session (TASK-85). */
  setImpersonating(value: boolean): void {
    this.impersonating = value;
  }

  isImpersonating(): boolean {
    return this.impersonating;
  }

  clearAccessToken(): void {
    this.accessToken = null;
    this.tokenUserId = undefined;
    this.sessionEpoch += 1;
  }

  /** Adopts an externally-minted access token (TASK-59 impersonation). */
  setAccessToken(token: string): void {
    this.accessToken = token;
    this.tokenUserId = undefined;
    this.sessionEpoch += 1;
  }

  /** The register response decides whether a session starts or a code is required. */
  async register(
    email: string,
    password: string,
    displayName?: string,
  ): Promise<AuthResponseDto | RegistrationChallengeResponse> {
    return withInteractiveAuthLock(async () => {
      const response = await this.request<
        AuthResponseDto | RegistrationChallengeResponse
      >("/auth/register", {
        section: "auth",
        method: "POST",
        body: { email, password, displayName },
        auth: false,
      });
      if ("status" in response) {
        if (response.status !== "check_email") throw new ApiError(502, null);
        return response;
      }
      if (!response.accessToken || !response.user?.id)
        throw new ApiError(502, null);
      this.accessToken = response.accessToken;
      this.tokenUserId = response.user.id;
      this.sessionEpoch += 1;
      setPendingLogout(false);
      return response;
    });
  }

  async resendRegistration(email: string, password: string): Promise<void> {
    const response = await this.request<RegistrationChallengeResponse>(
      "/auth/registration/resend",
      {
        section: "auth",
        method: "POST",
        body: { email, password },
        auth: false,
      },
    );
    if (response?.status !== "check_email") throw new ApiError(502, null);
  }

  async confirmRegistration(
    email: string,
    password: string,
    code: string,
  ): Promise<void> {
    const response = await this.request<RegistrationConfirmedResponse>(
      "/auth/registration/confirm",
      {
        section: "auth",
        method: "POST",
        body: { email, password, code },
        auth: false,
      },
    );
    if (response?.status !== "verified") throw new ApiError(502, null);
  }

  /** `POST /auth/login` — starts the session; the refresh cookie is set. */
  async login(email: string, password: string): Promise<AuthResponseDto> {
    return withInteractiveAuthLock(async () => {
      const response = await this.request<AuthResponseDto>("/auth/login", {
        section: "auth",
        method: "POST",
        body: { email, password },
        auth: false,
      });
      this.accessToken = response.accessToken;
      this.tokenUserId = response.user.id;
      this.sessionEpoch += 1;
      setPendingLogout(false);
      return response;
    });
  }

  async requestPasswordReset(email: string): Promise<void> {
    await this.request("/auth/password/reset/request", {
      section: "auth",
      method: "POST",
      body: { email },
      auth: false,
    });
  }

  async confirmPasswordReset(
    email: string,
    code: string,
    newPassword: string,
  ): Promise<void> {
    await this.request("/auth/password/reset/confirm", {
      section: "auth",
      method: "POST",
      body: { email, code, newPassword },
      auth: false,
    });
  }

  /** `POST /auth/logout` — revokes the refresh session server-side. */
  async logout(): Promise<void> {
    setPendingLogout(true);
    // Invalidate a refresh that is already in flight before waiting for the
    // lock: its late `Set-Cookie` must not resurrect the session. The lock
    // then orders the logout request after that refresh, so the browser
    // sends (and the server revokes) the freshly rotated cookie.
    const epoch = ++this.sessionEpoch;
    try {
      await withInteractiveAuthLock(async () => {
        // A login/register that won the lock first owns the session now.
        if (epoch !== this.sessionEpoch) return;
        await this.request<{ status: "ok" }>("/auth/logout", {
          method: "POST",
          body: {},
          auth: false,
        });
        setPendingLogout(false);
      });
    } finally {
      if (epoch === this.sessionEpoch) this.clearAccessToken();
    }
  }

  async retryPendingLogout(): Promise<void> {
    await withInteractiveAuthLock(async () => {
      if (!hasPendingLogout()) return;
      // Never let a 401 retry a refresh while this lock is already held.
      await this.request("/auth/logout", {
        method: "POST",
        body: {},
        auth: false,
      });
      setPendingLogout(false);
    });
  }

  /**
   * `GET /auth/me` — verifies the in-memory access token. The response also
   * carries the TASK-166 token identity when the caller authenticated with a
   * personal API token, and `token: null` for a browser session.
   */
  me(): Promise<AuthMeResponseDto> {
    return this.request<AuthMeResponseDto>("/auth/me");
  }

  /** `GET /announcements/active` — banners the signed-in user should see. */
  activeAnnouncements(locale?: "en" | "ru"): Promise<AnnouncementDto[]> {
    const query = locale ? `?locale=${encodeURIComponent(locale)}` : "";
    return this.request<AnnouncementDto[]>(`/announcements/active${query}`);
  }

  /**
   * `POST /announcements/:id/dismiss` — remember this version as closed for
   * the signed-in user. The server owns the state, so it survives a new
   * device and never leaks to another account in the same browser.
   */
  dismissAnnouncement(
    id: string,
    version: number,
  ): Promise<AnnouncementDismissResponse> {
    return this.request<AnnouncementDismissResponse>(
      `/announcements/${encodeURIComponent(id)}/dismiss`,
      { method: "POST", body: { version } },
    );
  }

  /**
   * `GET /auth/oauth/providers` (TASK-54) — which external login buttons the
   * sign-in screen should render. A failure means "no buttons", never an
   * error state: password login must stay fully functional without it.
   */
  async listOAuthProviders(
    section?: "auth" | "account",
  ): Promise<AuthOAuthProvidersResponse> {
    try {
      const body = await this.request<AuthOAuthProvidersResponse>(
        "/auth/oauth/providers",
        { auth: false, section },
      );
      // Defensive against a newer/older backend that answers differently.
      return {
        providers: Array.isArray(body?.providers) ? body.providers : [],
      };
    } catch {
      return { providers: [] };
    }
  }

  /** Full-page navigation target that starts the OAuth round trip. */
  oauthStartUrl(provider: string, returnTo: string): string {
    const params = new URLSearchParams({ returnTo });
    return `${apiBaseUrl()}/auth/oauth/${encodeURIComponent(provider)}/start?${params}`;
  }

  startOAuthLink(
    provider: string,
    password: string,
  ): Promise<{ redirectUrl: string }> {
    return this.request(`/auth/oauth/${encodeURIComponent(provider)}/link`, {
      method: "POST",
      body: { password },
    });
  }

  /**
   * `GET /auth/config` (TASK-38a) — public runtime flags for the sign-in
   * screen. The registration form requires an explicit admission flag.
   * Other consumers of public metadata retain their defaults when it is unavailable.
   */
  async authConfig(
    section?: "auth",
    options: { requireRegistrationFlag?: boolean } = {},
  ): Promise<AuthConfigResponse> {
    try {
      const body = await this.request<AuthConfigResponse>("/auth/config", {
        auth: false,
        section,
      });
      if (
        options.requireRegistrationFlag &&
        typeof body?.allowRegistration !== "boolean"
      )
        throw new ApiError(502, null);
      return {
        allowRegistration: body?.allowRegistration !== false,
        ...(body?.registrationFlow === "email-first"
          ? { registrationFlow: body.registrationFlow }
          : {}),
        allowPublicShares: body?.allowPublicShares !== false,
        docsBaseUrl: normalizeDocsBaseUrl(body?.docsBaseUrl),
        limits: {
          boards:
            typeof body?.limits?.boards === "number" && body.limits.boards > 0
              ? body.limits.boards
              : null,
          importBytes:
            typeof body?.limits?.importBytes === "number" &&
            body.limits.importBytes > 0
              ? body.limits.importBytes
              : MAX_IMPORT_BYTES,
        },
      };
    } catch (error) {
      if (options.requireRegistrationFlag) throw error;
      return {
        allowRegistration: true,
        allowPublicShares: true,
        docsBaseUrl: null,
        limits: { boards: null, importBytes: MAX_IMPORT_BYTES },
      };
    }
  }

  /** TASK-166: self-service data export (session-only). */
  requestAccountExport(): Promise<UserDataExportDto> {
    return this.request<UserDataExportDto>("/users/me/export", {
      method: "POST",
      body: {},
    });
  }

  accountExportStatus(exportId: string): Promise<UserDataExportDto> {
    return this.request<UserDataExportDto>(
      `/users/me/export/${encodeURIComponent(exportId)}`,
    );
  }

  latestAccountExport(): Promise<UserDataExportDto | null> {
    return this.request<UserDataExportDto | null>("/users/me/export/latest");
  }

  /** Download a ready export as a blob (session-only, TTL link). */
  async downloadAccountExport(exportId: string): Promise<Blob> {
    const response = await this.requestRaw(
      `/users/me/export/${encodeURIComponent(exportId)}/download`,
    );
    return readBody(response, "blob").catch(() => {
      throw new ApiError(
        0,
        null,
        undefined,
        false,
        response.headers.get("x-request-id"),
      );
    });
  }

  /** TASK-166: OAuth-only accounts request a one-time email code first. */
  requestAccountDeletionCode(
    body: RequestAccountDeletionCodeRequest,
  ): Promise<RequestAccountDeletionCodeResponse> {
    return this.request<RequestAccountDeletionCodeResponse>(
      "/users/me/delete/request-code",
      { method: "POST", body },
    );
  }

  /** TASK-166: disable and schedule the account erasure. */
  deleteAccount(body: DeleteAccountRequest): Promise<DeleteAccountResponse> {
    return this.request<DeleteAccountResponse>("/users/me", {
      method: "DELETE",
      body,
    });
  }

  /** `PATCH /users/me` — display name / avatar color (TASK-36.1). */
  updateProfile(patch: UpdateProfileRequest): Promise<AuthUserDto> {
    return this.request<AuthUserDto>("/users/me", {
      section: "account",
      method: "PATCH",
      body: patch,
    });
  }

  /**
   * `PATCH /users/me/notification-settings` (TASK-166.9): the account-level
   * email switches. The in-app attention inbox is unaffected.
   */
  updateNotificationSettings(
    patch: UpdateNotificationSettingsRequest,
  ): Promise<NotificationSettingsDto> {
    return this.request<NotificationSettingsDto>(
      "/users/me/notification-settings",
      { method: "PATCH", body: patch },
    );
  }

  /**
   * `POST /auth/password` — verifies the current password and revokes every
   * other refresh session (TASK-36.1). Lives under `/auth` so the refresh
   * cookie is actually sent and identifies the caller's session.
   */
  changePassword(
    currentPassword: string,
    newPassword: string,
    oauthProof?: string,
  ): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>("/auth/password", {
      section: "account",
      method: "POST",
      body: {
        currentPassword,
        newPassword,
        ...(oauthProof === undefined ? {} : { oauthProof }),
      },
    });
  }

  /**
   * `POST /auth/verify-email` (TASK-53) — activates the account with the
   * 6-digit code from the signup email; the response carries the fresh
   * profile (the session itself stays valid).
   */
  verifyEmail(code: string): Promise<{ user: AuthUserDto }> {
    return this.request<{ user: AuthUserDto }>("/auth/verify-email", {
      section: "auth",
      method: "POST",
      body: { code },
    });
  }

  /**
   * `POST /auth/verify-email/resend` (TASK-53) — a fresh code goes to the
   * registered address.
   */
  resendEmailVerification(): Promise<{ expiresAt: number; queued: boolean }> {
    return this.request<{ expiresAt: number; queued: boolean }>(
      "/auth/verify-email/resend",
      {
        section: "auth",
        method: "POST",
        body: {},
      },
    );
  }

  /**
   * `POST /auth/email/change/request` (TASK-51) — step 1 of the double
   * opt-in: verifies the current password and emails a 6-digit code to the
   * new address. The code itself never travels through this client.
   */
  requestEmailChange(
    newEmail: string,
    currentPassword: string,
  ): Promise<{ expiresAt: number; queued: boolean }> {
    return this.request<{ expiresAt: number; queued: boolean }>(
      "/auth/email/change/request",
      {
        method: "POST",
        body: { newEmail, currentPassword },
      },
    );
  }

  /**
   * `POST /auth/email/change/confirm` (TASK-51) — step 2: the code swaps
   * the address and the response carries a fresh session (same contract as
   * login), so the stored access token is replaced here.
   */
  async confirmEmailChange(code: string): Promise<AuthResponseDto> {
    // No auth lock here: unlike login/logout/refresh this endpoint sets no
    // refresh cookie, so it cannot overwrite the session cookie. The epoch
    // check below is enough to drop a late answer for a previous account,
    // and keeping the request outside the lock lets a 401 retry refresh
    // without re-entering the same Web Lock.
    const epoch = this.sessionEpoch;
    const response = await this.request<AuthResponseDto>(
      "/auth/email/change/confirm",
      {
        method: "POST",
        body: { code },
      },
    );
    if (epoch !== this.sessionEpoch)
      throw new ApiError(
        0,
        null,
        "Session changed during email confirmation",
        true,
      );
    this.accessToken = response.accessToken;
    this.tokenUserId = response.user.id;
    this.sessionEpoch += 1;
    return response;
  }

  /** `GET /users/me/tokens` — personal API tokens (TASK-36.1). */
  listTokens(): Promise<UserTokenDto[]> {
    return this.request<UserTokenDto[]>("/users/me/tokens");
  }

  /** `POST /users/me/tokens` — plaintext returned exactly once. */
  createToken(body: CreateUserTokenRequest): Promise<CreateUserTokenResponse> {
    return this.request<CreateUserTokenResponse>("/users/me/tokens", {
      method: "POST",
      body,
    });
  }

  /**
   * `PATCH /users/me/tokens/:id` — session-only owner edit of the
   * human-facing limits/scope (TASK-166.15). Never sends or accepts the
   * secret.
   */
  updateToken(id: string, body: UpdateUserTokenRequest): Promise<UserTokenDto> {
    return this.request<UserTokenDto>(
      `/users/me/tokens/${encodeURIComponent(id)}`,
      { method: "PATCH", body },
    );
  }

  /** Rotate in one session-only request. The new secret cannot be replayed. */
  replaceToken(id: string): Promise<CreateUserTokenResponse> {
    return this.request<CreateUserTokenResponse>(
      `/users/me/tokens/${encodeURIComponent(id)}/replace`,
      { method: "POST" },
    );
  }

  /** `DELETE /users/me/tokens/:id` — revoke (idempotent). */
  revokeToken(id: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(
      `/users/me/tokens/${encodeURIComponent(id)}`,
      { method: "DELETE", body: {} },
    );
  }

  /**
   * `DELETE /users/me/tokens/:id/permanent` — remove a revoked key's record
   * (JC-088). The server refuses an active key; history stays readable.
   */
  deleteTokenRecord(id: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(
      `/users/me/tokens/${encodeURIComponent(id)}/permanent`,
      { method: "DELETE", body: {} },
    );
  }

  /** `POST /users/me/tokens/:id/pause` — reversible token-level stop. */
  pauseToken(id: string, reason?: string): Promise<UserTokenDto> {
    return this.request<UserTokenDto>(
      `/users/me/tokens/${encodeURIComponent(id)}/pause`,
      { method: "POST", body: reason === undefined ? {} : { reason } },
    );
  }

  /** `POST /users/me/tokens/:id/resume` — clears only the individual pause. */
  resumeToken(id: string, reason?: string): Promise<UserTokenDto> {
    return this.request<UserTokenDto>(
      `/users/me/tokens/${encodeURIComponent(id)}/resume`,
      { method: "POST", body: reason === undefined ? {} : { reason } },
    );
  }

  /** `POST /agents/pause-all` — account-wide reversible stop. */
  pauseAllTokens(reason?: string): Promise<AgentStopAllPauseDto> {
    return this.request<AgentStopAllPauseDto>("/agents/pause-all", {
      method: "POST",
      body: reason === undefined ? {} : { reason },
    });
  }

  /** `POST /agents/resume-all` — clears the bulk stop, not individual pauses. */
  resumeAllTokens(reason?: string): Promise<AgentStopAllPauseDto> {
    return this.request<AgentStopAllPauseDto>("/agents/resume-all", {
      method: "POST",
      body: reason === undefined ? {} : { reason },
    });
  }

  // --------------------------------------- approvals + agent pause (166.14)

  /** `GET /boards/:id/approvals` — board ADMIN or the requesting token. */
  listApprovals(
    boardId: string,
    query: ApprovalListQuery = {},
  ): Promise<ApprovalRequestDto[]> {
    const params = new URLSearchParams();
    if (query.status !== undefined) params.set("status", query.status);
    if (query.kind !== undefined) params.set("kind", query.kind);
    if (query.cardId !== undefined) params.set("cardId", query.cardId);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const suffix = params.toString() === "" ? "" : `?${params.toString()}`;
    return this.request<ApprovalRequestDto[]>(
      `/boards/${boardId}/approvals${suffix}`,
    );
  }

  /** `GET /boards/:id/approvals/:approvalId` — includes the exact plan. */
  getApproval(
    boardId: string,
    approvalId: string,
  ): Promise<ApprovalRequestDto> {
    return this.request<ApprovalRequestDto>(
      `/boards/${boardId}/approvals/${encodeURIComponent(approvalId)}`,
    );
  }

  /**
   * `POST /boards/:id/approvals/:approvalId/decision` — session-only board
   * ADMIN. Approving authorizes the exact `planHash`; the agent still applies
   * the plan itself.
   */
  decideApproval(
    boardId: string,
    approvalId: string,
    body: ApprovalDecisionRequest,
  ): Promise<ApprovalRequestDto> {
    return this.request<ApprovalRequestDto>(
      `/boards/${boardId}/approvals/${encodeURIComponent(approvalId)}/decision`,
      { method: "POST", body },
    );
  }

  /** `POST /boards/:id/approvals/:approvalId/cancel` — requester or ADMIN. */
  cancelApproval(
    boardId: string,
    approvalId: string,
  ): Promise<ApprovalRequestDto> {
    return this.request<ApprovalRequestDto>(
      `/boards/${boardId}/approvals/${encodeURIComponent(approvalId)}/cancel`,
      { method: "POST", body: {} },
    );
  }

  // ------------------------------------------------- runs + policy (166.15)

  /** `GET /boards/:id/runs` — summaries without commands/pre-images. */
  listRuns(
    boardId: string,
    query: RunListQuery = {},
  ): Promise<RunSummaryDto[]> {
    const params = new URLSearchParams();
    if (query.status !== undefined) params.set("status", query.status);
    if (query.kind !== undefined) params.set("kind", query.kind);
    if (query.apiTokenId !== undefined)
      params.set("apiTokenId", query.apiTokenId);
    if (query.agentSessionId !== undefined)
      params.set("agentSessionId", query.agentSessionId);
    if (query.clientRunId !== undefined)
      params.set("clientRunId", query.clientRunId);
    if (query.from !== undefined) params.set("from", String(query.from));
    if (query.to !== undefined) params.set("to", String(query.to));
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.cursor !== undefined) params.set("cursor", query.cursor);
    const suffix = params.toString() === "" ? "" : `?${params.toString()}`;
    return this.request<RunSummaryDto[]>(
      `/boards/${encodeURIComponent(boardId)}/runs${suffix}`,
    );
  }

  /** `GET /boards/:id/runs/:runId` — pre-images are ADMIN JWT only. */
  getRun(boardId: string, runId: string): Promise<RunDetailDto> {
    return this.request<RunDetailDto>(
      `/boards/${encodeURIComponent(boardId)}/runs/${encodeURIComponent(runId)}`,
    );
  }

  /** `POST …/runs/:runId/revert/preview` — dry-run, writes nothing. */
  previewRunRevert(boardId: string, runId: string): Promise<RevertPreviewDto> {
    return this.request<RevertPreviewDto>(
      `/boards/${encodeURIComponent(boardId)}/runs/${encodeURIComponent(runId)}/revert/preview`,
      { method: "POST", body: {} },
    );
  }

  /** `POST …/runs/:runId/revert` — session-only board ADMIN apply. */
  revertRun(
    boardId: string,
    runId: string,
    body: RevertRunRequest,
  ): Promise<RunDetailDto> {
    return this.request<RunDetailDto>(
      `/boards/${encodeURIComponent(boardId)}/runs/${encodeURIComponent(runId)}/revert`,
      { method: "POST", body },
    );
  }

  /** `GET /boards/:id/agent-policy` — session-only board ADMIN (166.15). */
  getBoardAgentPolicy(boardId: string): Promise<BoardAgentPolicyStateDto> {
    return this.request<BoardAgentPolicyStateDto>(
      `/boards/${encodeURIComponent(boardId)}/agent-policy`,
    );
  }

  /** `PATCH /boards/:id/agent-policy` — CAS on `agentPolicyVersion`. */
  updateBoardAgentPolicy(
    boardId: string,
    body: UpdateBoardAgentPolicyRequest,
  ): Promise<BoardAgentPolicyStateDto> {
    return this.request<BoardAgentPolicyStateDto>(
      `/boards/${encodeURIComponent(boardId)}/agent-policy`,
      { method: "PATCH", body },
    );
  }

  /** `POST /boards/:id/agents/pause` — board-level agent stop. */
  pauseBoardAgents(
    boardId: string,
    reason?: string,
  ): Promise<BoardAgentPauseDto> {
    return this.request<BoardAgentPauseDto>(`/boards/${boardId}/agents/pause`, {
      method: "POST",
      body: reason === undefined ? {} : { reason },
    });
  }

  /** `POST /boards/:id/agents/resume` — clears the board-level stop. */
  resumeBoardAgents(
    boardId: string,
    reason?: string,
  ): Promise<BoardAgentPauseDto> {
    return this.request<BoardAgentPauseDto>(
      `/boards/${boardId}/agents/resume`,
      {
        method: "POST",
        body: reason === undefined ? {} : { reason },
      },
    );
  }

  /**
   * Why the last `refreshSession()` returned `null`: a genuine anonymous
   * boot, a transport failure, or a server/gateway failure. The boot gate
   * uses it to avoid showing the sign-in screen for an offline server.
   */
  getRefreshFailure(): RefreshFailureReason | null {
    return this.refreshFailure;
  }

  getRefreshRequestId(): string | undefined {
    return this.refreshRequestId;
  }

  getTransientRefreshError(): ApiError | null {
    switch (this.refreshFailure) {
      case "offline":
        return new ApiError(0, null, undefined, false, this.refreshRequestId);
      case "server":
        return new ApiError(503, null, undefined, false, this.refreshRequestId);
      case "rateLimited":
        return new ApiError(
          429,
          { code: "rate_limited" },
          undefined,
          false,
          this.refreshRequestId,
        );
      default:
        return null;
    }
  }

  /**
   * Restore the session from the refresh cookie via `POST /auth/refresh`.
   * Single-flight: every caller shares one in-flight refresh; a failure
   * clears the token and returns `null` (no `onAuthLost` here — a cold boot
   * asks precisely to learn whether a session exists, and the login screen
   * is the answer, not an error).
   */
  refreshSession(operation?: object): Promise<AuthResponseDto | null> {
    if (this.refreshPromise === null) {
      this.refreshPromise = this.runRefresh(operation).finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  private async runRefresh(
    operation?: object,
  ): Promise<AuthResponseDto | null> {
    this.refreshFailure = null;
    this.refreshRequestId = undefined;
    // A view-as tab must never rotate into the master session (TASK-85).
    if (this.impersonating) return null;
    // A failed offline logout leaves the server cookie alive; do not let a
    // reload silently restore the session before `retryPendingLogout`.
    if (hasPendingLogout()) return null;
    const epoch = this.sessionEpoch;
    try {
      const response = await withRefreshLock(() =>
        this.request<AuthResponseDto>("/auth/refresh", {
          operation,
          section: "auth",
          method: "POST",
          body: {},
          auth: false,
        }),
      );
      // A login/register that landed while this refresh was in flight owns
      // the session now; the refreshed user may even differ (account switch).
      if (epoch !== this.sessionEpoch) return null;
      this.accessToken = response.accessToken;
      this.tokenUserId = response.user.id;
      return response;
    } catch (error) {
      if (epoch !== this.sessionEpoch) return null;
      this.accessToken = null;
      if (error instanceof ApiError) {
        this.refreshRequestId = error.requestId;
        this.refreshFailure = error.offline
          ? "offline"
          : error.status === 429
            ? "rateLimited"
            : error.status >= 500 || error.status === 408
              ? "server"
              : "anonymous";
      } else {
        this.refreshFailure = "offline";
      }
      return null;
    }
  }

  listBoards(): Promise<BoardSummary[]> {
    return this.request<BoardSummary[]>("/boards");
  }

  createBoard(
    title: string,
    options?: {
      template?: BoardTemplateSelection;
      templateLocale?: BoardStarterLocale;
      templateDate?: string;
      templateUtcOffsetMinutes?: number;
    },
    operation?: object,
  ): Promise<BoardAggregate> {
    return this.requestIdempotent<BoardAggregate>("/boards", {
      method: "POST",
      operation,
      body: { title, ...options },
      headers: { "Idempotency-Key": createId() },
    });
  }

  /**
   * Legacy full aggregate. TASK-200.9 gated it behind an explicit
   * `projection=full` for clients that declare the read model; internal
   * callers (admin, export, old-server fallback) ask for it here.
   */
  getBoard(boardId: string, operation?: object): Promise<BoardAggregate> {
    return this.request<BoardAggregate>(
      `/boards/${encodeURIComponent(boardId)}?projection=full`,
      {
        operation,
        section: "board",
        headers: { "X-Janosik-Read-Model": "full" },
      },
    );
  }

  /**
   * The aggregate plus the command `seq` it reflects (`X-Board-Seq`, TASK-30)
   * — the baseline the realtime stream resumes from. The body stays the
   * plain aggregate, so nothing about the board shape changes.
   */
  async getBoardSnapshot(
    boardId: string,
    operation?: object,
  ): Promise<{ board: BoardAggregate; seq: number }> {
    const { data, headers } = await this.requestWithHeaders<BoardAggregate>(
      `/boards/${encodeURIComponent(boardId)}?projection=full`,
      {
        operation,
        section: "board",
        headers: { "X-Janosik-Read-Model": "full" },
      },
    );
    const header = headers.get("X-Board-Seq");
    // No header = an older/proxied server with no baseline; a present but
    // malformed value must not silently become a huge or negative seq.
    if (header === null) return { board: data, seq: 0 };
    const seq = /^\d+$/.test(header) ? Number(header) : Number.NaN;
    return {
      board: data,
      seq: Number.isSafeInteger(seq) && seq >= 0 ? seq : 0,
    };
  }

  /**
   * TASK-200.9: the board read model's initial view. A `404`/`405` from an
   * older server means the caller should fall back to `getBoardSnapshot`;
   * the store does exactly that once per board.
   */
  getBoardSummary(
    boardId: string,
    opts: { limit?: number } = {},
    operation?: object,
  ): Promise<BoardReadSummaryDto> {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const query = params.toString();
    const path = `/boards/${encodeURIComponent(boardId)}/summary${query === "" ? "" : `?${query}`}`;
    const init = {
      operation,
      section: "board" as const,
      headers: { "X-Janosik-Read-Model": "v1" },
    };
    if (!localTransport) return this.request<BoardReadSummaryDto>(path, init);
    return this.requestWithHeaders<BoardReadSummaryDto>(path, init).then(
      ({ data, headers }) => {
        const cursor = headers.get("X-Board-Seq");
        if (
          !Number.isSafeInteger(data.seq) ||
          data.seq < 0 ||
          data.seq !== data.atSeq ||
          (cursor !== null && cursor !== String(data.seq))
        )
          throw new Error("Inconsistent desktop board cursor");
        return data;
      },
    );
  }

  /** TASK-200.9: one bounded summary page for a column or the archive. */
  listBoardCards(
    boardId: string,
    opts: {
      columnId?: string;
      archived?: boolean;
      cursor?: string;
      limit?: number;
    },
    operation?: object,
  ): Promise<BoardCardPageDto> {
    const params = new URLSearchParams();
    if (opts.columnId !== undefined) params.set("columnId", opts.columnId);
    if (opts.archived === true) params.set("archived", "1");
    if (opts.cursor !== undefined) params.set("cursor", opts.cursor);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    const query = params.toString();
    return this.request<BoardCardPageDto>(
      `/boards/${encodeURIComponent(boardId)}/cards${query === "" ? "" : `?${query}`}`,
      {
        operation,
        section: "board",
        headers: { "X-Janosik-Read-Model": "v1" },
      },
    );
  }

  /**
   * TASK-200.9 rolling-deploy fallback: an older server (previous fix
   * series) has no command-response preimage but still exposes this read.
   * The provider snapshots it before DELETE_LABEL only as a fallback; a new
   * server's locked response overwrites it.
   */
  getLabelAssignments(
    boardId: string,
    labelId: string,
  ): Promise<LabelAssignment[]> {
    return this.request<LabelAssignment[]>(
      `/boards/${encodeURIComponent(boardId)}/labels/${encodeURIComponent(labelId)}/assignments`,
      { headers: { "X-Janosik-Read-Model": "v1" } },
    );
  }

  /** E4: one epic with its description (loaded lazily by the detail modal). */
  getBoardEpicDetail(
    boardId: string,
    epicId: string,
  ): Promise<BoardEpicDetailDto> {
    return this.request<BoardEpicDetailDto>(
      `/boards/${encodeURIComponent(boardId)}/epics/${encodeURIComponent(epicId)}`,
      { headers: { "X-Janosik-Read-Model": "v1" } },
    );
  }

  resolveBoardCardIssueKey(
    boardId: string,
    issueKey: string,
  ): Promise<{ cardId: string }> {
    return this.request<{ cardId: string }>(
      `/boards/${encodeURIComponent(boardId)}/cards/by-key/${encodeURIComponent(issueKey)}`,
    );
  }

  /** TASK-200.9: one full card (description, checklists, links). */
  getBoardCardDetail(
    boardId: string,
    cardId: string,
    operation?: object,
  ): Promise<BoardCardDetailDto> {
    return this.request<BoardCardDetailDto>(
      `/boards/${encodeURIComponent(boardId)}/cards/${encodeURIComponent(cardId)}`,
      {
        operation,
        section: "board",
        headers: { "X-Janosik-Read-Model": "v1" },
      },
    );
  }

  /**
   * TASK-200.9: bounded full-card preimages for undo. Chunked by the caller
   * at `BOARD_CARD_DETAIL_BATCH_MAX` (50).
   */
  getBoardCardDetails(
    boardId: string,
    ids: readonly string[],
  ): Promise<BoardCardDetailsDto> {
    const params = new URLSearchParams({
      ids: ids.join(","),
      detail: "full",
    });
    return this.request<BoardCardDetailsDto>(
      `/boards/${encodeURIComponent(boardId)}/cards?${params.toString()}`,
      { headers: { "X-Janosik-Read-Model": "v1" } },
    );
  }

  /**
   * Cards of one board matching `query` (TASK-157, TASK-177.13). The server
   * reaches comments and attachment filenames that the board aggregate does
   * not carry; `matches` tells the filter which of those hits to merge.
   */
  searchBoardCards(
    boardId: string,
    query: string,
    opts: { includeMatches?: boolean } = {},
  ): Promise<BoardCardSearchResult> {
    const params = new URLSearchParams({ q: query });
    if (opts.includeMatches === false) params.set("includeMatches", "0");
    return this.request<BoardCardSearchResult>(
      `/boards/${encodeURIComponent(boardId)}/search?${params.toString()}`,
    );
  }

  /**
   * Comment/attachment matches across every board the caller can see
   * (TASK-177.13). One request for the palette — never a search per board.
   */
  searchWorkspaceMatches(query: string): Promise<WorkspaceSearchResult> {
    return this.request<WorkspaceSearchResult>(
      `/boards/search?q=${encodeURIComponent(query)}`,
    );
  }

  searchWorkspaceReferences(
    query: string,
  ): Promise<WorkspaceReferenceMatch[] | undefined> {
    const params = new URLSearchParams({ q: query, references: "1" });
    return this.request<WorkspaceSearchResult>(
      "/boards/search?" + params.toString(),
    ).then((result) => result.referenceMatches);
  }

  deleteBoard(boardId: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(`/boards/${boardId}`, {
      method: "DELETE",
    });
  }

  /**
   * `GET /boards/:id/export` (TASK-177.7). The server streams the exact
   * validated export string, so it is returned as text and never parsed back
   * into an object only to be serialized a second time. A `413` surfaces as
   * `ApiError.status === 413` for the Data menu's explicit message.
   */
  async exportBoard(boardId: string): Promise<string> {
    const response = await this.requestRaw(
      `/boards/${encodeURIComponent(boardId)}/export`,
    );
    return readBody(response, "text");
  }

  /** `GET /boards/:id/deleted` — Recently deleted (TASK-177.7). */
  listDeleted(boardId: string): Promise<DeletedBoardItemsDto> {
    return this.request<DeletedBoardItemsDto>(
      `/boards/${encodeURIComponent(boardId)}/deleted`,
    );
  }

  /** `POST /boards/:id/deleted/:type/:itemId/restore` (TASK-177.7). */
  restoreDeleted(
    boardId: string,
    type: DeletedItemType,
    itemId: string,
  ): Promise<{ status: "ok"; unavailableAttachmentIds?: string[] }> {
    return this.request(
      `/boards/${encodeURIComponent(boardId)}/deleted/${type}/${encodeURIComponent(itemId)}/restore`,
      { method: "POST", body: {} },
    );
  }

  listDeletedDesktopBoards(): Promise<
    Omit<DeletedBoardItemsDto, "items"> & { items: DeletedDesktopBoard[] }
  > {
    return this.request("/boards/deleted");
  }

  restoreDeletedDesktopBoard(boardId: string, revision: number): Promise<void> {
    return this.request(
      `/boards/deleted/${encodeURIComponent(boardId)}/restore`,
      {
        method: "POST",
        body: { revision },
      },
    );
  }

  importBoards(envelope: BoardEnvelope): Promise<BoardAggregate[]> {
    return this.requestIdempotent<BoardAggregate[]>("/boards/import", {
      method: "POST",
      body: envelope,
      headers: { "Idempotency-Key": createId() },
    });
  }

  // ------------------------------------------- public shares (TASK-58)

  /** The board's public links (ADMIN) — for the "Share" dialog. */
  listShares(boardId: string): Promise<BoardShareDto[]> {
    return this.request<BoardShareDto[]>(`/boards/${boardId}/shares`);
  }

  createShare(
    boardId: string,
    request: CreateShareRequest,
  ): Promise<BoardShareDto> {
    return this.request<BoardShareDto>(`/boards/${boardId}/shares`, {
      method: "POST",
      body: request,
    });
  }

  /** Re-freeze a snapshot share with the board's current content. */
  refreshShare(boardId: string, shareId: string): Promise<BoardShareDto> {
    return this.request<BoardShareDto>(
      `/boards/${boardId}/shares/${shareId}/refresh`,
      { method: "POST" },
    );
  }

  updateShare(
    boardId: string,
    shareId: string,
    request: UpdateShareRequest,
  ): Promise<BoardShareDto> {
    return this.request<BoardShareDto>(`/boards/${boardId}/shares/${shareId}`, {
      method: "PATCH",
      body: request,
    });
  }

  revokeShare(boardId: string, shareId: string): Promise<BoardShareDto> {
    return this.request<BoardShareDto>(`/boards/${boardId}/shares/${shareId}`, {
      method: "DELETE",
    });
  }

  deleteRevokedShare(boardId: string, shareId: string): Promise<void> {
    return this.request<void>(
      `/boards/${boardId}/shares/${shareId}/permanent`,
      { method: "DELETE" },
    );
  }

  sendCommand(
    boardId: string,
    request: CommandRequest,
  ): Promise<CommandResponse> {
    // `keepalive` survives a reload mid-flight, but the browser caps a
    // keepalive body at ~64 KB (TASK-86): a big RESTORE_* command must be
    // sent without it rather than rejected by a synchronous TypeError.
    const bytes = new TextEncoder().encode(JSON.stringify(request)).length;
    return this.request<CommandResponse>(`/boards/${boardId}/commands`, {
      method: "POST",
      body: request,
      operation: this.commandOperation(boardId, request.commandId),
      section: "board",
      keepalive: bytes <= KEEPALIVE_MAX_BYTES,
    });
  }

  sendCommandsOnPageHide(
    boardId: string,
    commands: CommandRequest[],
  ): Promise<CommandBatchResponse> | undefined {
    if (
      this.accessToken === null ||
      commands.length === 0 ||
      commands.length > COMMAND_BATCH_MAX
    )
      return;
    const body: CommandBatchRequest = { commands };
    if (
      new TextEncoder().encode(JSON.stringify(body)).length >
      KEEPALIVE_MAX_BYTES
    )
      return;

    // The request starts inside pagehide and uses the current session.
    // If the page stays alive, the normal queue handles refresh and retries.
    return this.attempt<CommandBatchResponse>(
      `/boards/${boardId}/commands/batch`,
      {
        method: "POST",
        body,
        section: "board",
        keepalive: true,
      },
    ).then(({ data }) => data);
  }

  /**
   * Active members by default. `includeExpired` is only accepted by the
   * server for a board ADMIN and is used by the member-management dialog to
   * show/revoke lapsed VIEWER rows; pickers and filters never pass it.
   */
  listMembers(
    boardId: string,
    options: { includeExpired?: boolean } = {},
  ): Promise<BoardMemberDto[]> {
    const query = options.includeExpired ? "?includeExpired=1" : "";
    return this.request<BoardMemberDto[]>(`/boards/${boardId}/members${query}`);
  }

  listPendingInvitations(
    boardId: string,
  ): Promise<BoardPendingInvitationDto[]> {
    return this.request<BoardPendingInvitationDto[]>(
      `/boards/${boardId}/invitations`,
    );
  }

  inviteMember(
    boardId: string,
    request: InviteMemberRequest,
  ): Promise<BoardMemberDto> {
    return this.request<BoardMemberDto>(`/boards/${boardId}/members`, {
      method: "POST",
      body: request,
    });
  }

  updateMember(
    boardId: string,
    userId: string,
    request: UpdateMemberRequest,
  ): Promise<BoardMemberDto> {
    return this.request<BoardMemberDto>(
      `/boards/${boardId}/members/${userId}`,
      { method: "PATCH", body: request },
    );
  }

  removeMember(boardId: string, userId: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(
      `/boards/${boardId}/members/${userId}`,
      { method: "DELETE" },
    );
  }

  /**
   * Leave a board as the caller (TASK-177.2). The server refuses the last
   * ADMIN with `409 { code: "last_admin" }`; a successful call removes the
   * membership, writes `member_left` and publishes the membership SSE frame.
   */
  leaveBoard(boardId: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(`/boards/${boardId}/members/me`, {
      method: "DELETE",
    });
  }

  listAttentionNotifications(
    options: {
      cursor?: string;
      boardId?: string;
      category?: NotificationCategoryFilter;
      unreadOnly?: boolean;
      limit?: number;
    } = {},
  ): Promise<AttentionNotificationPage> {
    const query = new URLSearchParams({
      limit: String(options.limit ?? 20),
    });
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.boardId !== undefined) query.set("boardId", options.boardId);
    if (options.category !== undefined && options.category !== "all") {
      query.set("category", options.category);
    }
    if (options.unreadOnly === true) query.set("unreadOnly", "true");
    return this.request<AttentionNotificationPage>(
      `/users/me/notifications?${query}`,
    );
  }

  markAttentionRead(id: string): Promise<AttentionNotificationDto> {
    return this.request<AttentionNotificationDto>(
      `/users/me/notifications/${encodeURIComponent(id)}/read`,
      { method: "POST" },
    );
  }

  markAttentionUnread(id: string): Promise<AttentionNotificationDto> {
    return this.request<AttentionNotificationDto>(
      `/users/me/notifications/${encodeURIComponent(id)}/unread`,
      { method: "POST" },
    );
  }

  markAllAttentionRead(
    request: AttentionNotificationReadAllRequest = {},
  ): Promise<AttentionNotificationReadAllResponse> {
    return this.request<AttentionNotificationReadAllResponse>(
      "/users/me/notifications/read-all",
      {
        method: "POST",
        body: request,
      },
    );
  }

  listInvitations(): Promise<BoardInvitationDto[]> {
    return this.request<BoardInvitationDto[]>("/invitations");
  }

  acceptInvitation(invitationId: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(
      `/invitations/${invitationId}/accept`,
      { method: "POST" },
    );
  }

  declineInvitation(invitationId: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(
      `/invitations/${invitationId}/decline`,
      { method: "POST" },
    );
  }

  /**
   * Newest-first page of a card's comments (TASK-28 REST, TASK-37 UI).
   * `kind` narrows the page to one comment kind (TASK-157, D10).
   */
  listComments(
    cardId: string,
    cursor?: string,
    limit?: number,
    kind?: CommentKind,
  ): Promise<CommentPage> {
    return this.request<CommentPage>(
      `/cards/${encodeURIComponent(cardId)}/comments${pageQuery(cursor, limit, { kind })}`,
    );
  }

  /**
   * Post a comment. `commandId` is the idempotency key (TASK-99) — a retry
   * with the same key returns the first comment; a fresh one is generated
   * per call so an automatic retry never doubles the comment. `kind`
   * (TASK-157, D10) is the structured comment type; omitted = `note`.
   */
  createComment(
    cardId: string,
    text: string,
    commandId: string = createId(),
    kind?: CommentKind,
  ): Promise<CommentDto> {
    return this.request<CommentDto>(
      `/cards/${encodeURIComponent(cardId)}/comments`,
      {
        method: "POST",
        // The default kind is what the server assumes, so it is not sent.
        body: {
          text,
          commandId,
          ...(kind && kind !== DEFAULT_COMMENT_KIND ? { kind } : {}),
        },
      },
    );
  }

  /**
   * Read-only edit history of one live comment, newest revision first
   * (TASK-185.3, TASK-185.4). The server pages at 20 by default and caps at
   * 100; the opaque cursor is bound to this comment.
   */
  listCommentRevisions(
    commentId: string,
    cursor?: string,
    limit?: number,
    cardId?: string,
  ): Promise<CommentRevisionPage> {
    const scope =
      cardId === undefined ? "" : `/cards/${encodeURIComponent(cardId)}`;
    return this.request<CommentRevisionPage>(
      `${scope}/comments/${encodeURIComponent(commentId)}/revisions${pageQuery(cursor, limit)}`,
    );
  }

  /** Soft-deletes the caller's own comment; the server answers 403 otherwise. */
  deleteComment(commentId: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(
      `/comments/${encodeURIComponent(commentId)}`,
      { method: "DELETE" },
    );
  }

  /**
   * Edits the caller's own comment (TASK-176.2, TASK-177.11). Only the author
   * may edit; the server answers 403 otherwise and 404 for a deleted comment.
   * `text` and `kind` are both optional on the wire, but the UI always sends
   * the text it is editing and adds `kind` only when the author changed it.
   */
  updateComment(
    commentId: string,
    text?: string,
    kind?: CommentKind,
    expected?: UpdateCommentRequest,
  ): Promise<CommentDto> {
    const body = {
      ...(text !== undefined ? { text } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(expected?.text !== undefined ? { expectedText: expected.text } : {}),
      ...(expected?.kind !== undefined ? { expectedKind: expected.kind } : {}),
    };
    return this.request<CommentDto>(
      `/comments/${encodeURIComponent(commentId)}`,
      { method: "PATCH", body },
    );
  }

  /** Live attachments of one card, newest-first (TASK-47). */
  /**
   * TASK-180.2 L20: the list endpoint also reports the total number of live
   * blobs (including inline/description media it hides) in
   * `X-Attachment-Count`. Cache it per card so the UI cap is the server's
   * budget; `attachmentTotal` falls back to the loaded rows when an older
   * server sends no header.
   */
  attachmentTotal(cardId: string): number | undefined {
    return this.attachmentTotals.get(cardId);
  }

  listAttachments(cardId: string): Promise<AttachmentDto[]> {
    return this.listAttachmentPage(cardId, false);
  }

  listDetachedAttachments(cardId: string): Promise<AttachmentDto[]> {
    return this.listAttachmentPage(cardId, true);
  }

  private async listAttachmentPage(
    cardId: string,
    detached: boolean,
  ): Promise<AttachmentDto[]> {
    const { data, headers } = await this.requestWithHeaders<AttachmentDto[]>(
      `/cards/${encodeURIComponent(cardId)}/attachments${detached ? "?detached=1" : ""}`,
    );
    const raw = headers.get("X-Attachment-Count");
    if (raw !== null && /^\d+$/.test(raw)) {
      this.attachmentTotals.set(cardId, Number(raw));
    }
    return data;
  }

  /**
   * Upload one file (multipart); the server answers 400/413 on limits.
   * `inline` marks body-embedded media (pasted into a description/comment):
   * hidden from the attachment list, no card badge count.
   */
  uploadAttachment(
    cardId: string,
    file: File,
    opts: { inline?: boolean; description?: boolean } = {},
  ): Promise<AttachmentDto> {
    const form = new FormData();
    form.append("file", file, file.name);
    const path = `/cards/${encodeURIComponent(cardId)}/attachments${opts.inline ? "?inline=1" : opts.description ? "?description=1" : ""}`;
    if (localTransport) {
      // Reuse the same key and file if the local service committed the
      // multipart upload but its reply never reached the WebView.
      return this.requestIdempotent<AttachmentDto>(path, {
        method: "POST",
        form,
        headers: { "Idempotency-Key": createId() },
      });
    }
    return this.request<AttachmentDto>(path, { method: "POST", form });
  }

  /** Remove an attachment (uploader or board ADMIN). */
  deleteAttachment(attachmentId: string): Promise<{ status: "ok" }> {
    return this.request<{ status: "ok" }>(
      `/attachments/${encodeURIComponent(attachmentId)}`,
      { method: "DELETE" },
    );
  }

  /** The local writer must verify the file is still unused in its transaction. */
  async deleteUnusedAttachment(
    attachmentId: string,
  ): Promise<{ status: "ok" }> {
    if (!localTransport) throw new Error("Unavailable local route");
    return this.request<{ status: "ok" }>(
      `/attachments/${encodeURIComponent(attachmentId)}?unused=1`,
      { method: "DELETE" },
    );
  }

  /**
   * Fetch an attachment blob (binary — skips the JSON parse) so the caller
   * can save it; the endpoint sends `Content-Disposition: attachment`.
   */
  async fetchAttachment(
    attachmentId: string,
    operation?: object,
  ): Promise<Blob> {
    return (await this.fetchAttachmentWithDisposition(attachmentId, operation))
      .blob;
  }

  /** Keep the name and bytes from the same authorized content response. */
  async fetchAttachmentWithDisposition(
    attachmentId: string,
    operation?: object,
  ): Promise<{ blob: Blob; disposition: string | null }> {
    const response = await this.requestRaw(
      `/attachments/${encodeURIComponent(attachmentId)}/content`,
      operation,
    );
    const blob = await readBody(response, "blob").catch(() => {
      throw new ApiError(
        0,
        null,
        undefined,
        false,
        response.headers.get("x-request-id"),
      );
    });
    return { blob, disposition: response.headers.get("Content-Disposition") };
  }

  /**
   * Fetch a media derivative (TASK-70): the image thumbnail or the video
   * poster. Falls back to the full blob when the server has no derivative.
   */
  async fetchAttachmentDerivative(
    attachmentId: string,
    kind: "thumbnail" | "poster",
  ): Promise<Blob> {
    const operation = {};
    try {
      const response = await this.requestRaw(
        `/attachments/${encodeURIComponent(attachmentId)}/${kind}`,
        operation,
      );
      return await readBody(response, "blob");
    } catch {
      return this.fetchAttachment(attachmentId, operation);
    }
  }

  /** Upload the profile avatar image (TASK-47). */
  uploadAvatar(file: File): Promise<AuthUserDto> {
    const form = new FormData();
    form.append("file", file, file.name);
    return this.request<AuthUserDto>("/users/me/avatar", {
      section: "account",
      method: "PATCH",
      form,
    });
  }

  /**
   * Fetch a user's avatar image as a blob (404 when the user has none).
   * The endpoint is served with long-lived `immutable` caching, so callers
   * pass the stored name as `version` — a new upload produces a new URL and
   * the browser cache cannot return the previous image.
   */
  async fetchUserAvatar(userId: string, version?: string): Promise<Blob> {
    const base = `/users/${encodeURIComponent(userId)}/avatar`;
    const response = await this.requestRaw(
      version ? `${base}?v=${encodeURIComponent(version)}` : base,
    );
    return readBody(response, "blob");
  }

  /** Newest-first history of one card (TASK-28 feed, diffs TASK-37). */
  cardActivity(
    cardId: string,
    cursor?: string,
    limit?: number,
  ): Promise<ActivityFeedPage> {
    return this.request<ActivityFeedPage>(
      `/cards/${encodeURIComponent(cardId)}/activity${pageQuery(cursor, limit)}`,
    );
  }

  /** Newest-first board-wide feed for the Watch view (commands + activity). */
  boardActivity(
    boardId: string,
    cursor?: string,
    limit?: number,
  ): Promise<ActivityFeedPage> {
    return this.request<ActivityFeedPage>(
      `/boards/${encodeURIComponent(boardId)}/activity${pageQuery(cursor, limit)}`,
    );
  }

  /**
   * `GET /agents/overview` — session-only read-only aggregation (TASK-179.10).
   * The `/agents` control room uses one call for scope-correct counts and
   * rows. A PAT is refused with `403 pat_forbidden`; callers must render that
   * as unknown, never as a zero count.
   */
  agentsOverview(
    query: AgentsOverviewQuery = {},
  ): Promise<AgentsOverviewResponse> {
    const params = new URLSearchParams();
    if (query.section !== undefined) params.set("section", query.section);
    if (query.boardId !== undefined) params.set("boardId", query.boardId);
    if (query.q !== undefined) params.set("q", query.q);
    if (query.status !== undefined) params.set("status", String(query.status));
    if (query.kind !== undefined) params.set("kind", String(query.kind));
    if (query.tokenId !== undefined) params.set("tokenId", query.tokenId);
    if (query.sessionId !== undefined) params.set("sessionId", query.sessionId);
    if (query.from !== undefined) params.set("from", String(query.from));
    if (query.to !== undefined) params.set("to", String(query.to));
    if (query.cursor !== undefined) params.set("cursor", query.cursor);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const suffix = params.toString() === "" ? "" : `?${params.toString()}`;
    return this.request<AgentsOverviewResponse>(`/agents/overview${suffix}`);
  }

  /** `GET /boards/:id/agent-sessions` — any board member (TASK-166.1). */
  listAgentSessions(
    boardId: string,
    active = false,
  ): Promise<AgentSessionDto[]> {
    const query = active ? "?active=1" : "";
    return this.request<AgentSessionDto[]>(
      `/boards/${encodeURIComponent(boardId)}/agent-sessions${query}`,
    );
  }

  /** `GET /boards/:id/agent-sessions/:sessionId` — any board member. */
  getAgentSession(
    boardId: string,
    sessionId: string,
  ): Promise<AgentSessionDto> {
    return this.request<AgentSessionDto>(
      `/boards/${encodeURIComponent(boardId)}/agent-sessions/${encodeURIComponent(sessionId)}`,
    );
  }

  /** `POST .../:sessionId/pause` — session-only board ADMIN (TASK-166.3). */
  pauseAgentSession(
    boardId: string,
    sessionId: string,
    reason?: string,
  ): Promise<AgentSessionDto> {
    return this.request<AgentSessionDto>(
      `/boards/${encodeURIComponent(boardId)}/agent-sessions/${encodeURIComponent(sessionId)}/pause`,
      { method: "POST", body: { reason } },
    );
  }

  /** `POST .../:sessionId/resume` — session-only board ADMIN (TASK-166.3). */
  resumeAgentSession(
    boardId: string,
    sessionId: string,
    reason?: string,
  ): Promise<AgentSessionDto> {
    return this.request<AgentSessionDto>(
      `/boards/${encodeURIComponent(boardId)}/agent-sessions/${encodeURIComponent(sessionId)}/resume`,
      { method: "POST", body: { reason } },
    );
  }

  /**
   * `POST .../:sessionId/end` — the session's own token or a board ADMIN.
   * Ending releases the claims the session holds.
   */
  endAgentSession(
    boardId: string,
    sessionId: string,
    body: EndAgentSessionRequest = {},
  ): Promise<AgentSessionDto> {
    return this.request<AgentSessionDto>(
      `/boards/${encodeURIComponent(boardId)}/agent-sessions/${encodeURIComponent(sessionId)}/end`,
      { method: "POST", body },
    );
  }

  /** One HTTP round-trip with token, 401-refresh-retry and JSON handling. */
  private async request<T>(
    path: string,
    init: RequestInitLike = {},
  ): Promise<T> {
    return (await this.requestWithHeaders<T>(path, init)).data;
  }

  /**
   * TASK-180.2 M17: a POST that carries an `Idempotency-Key` may be sent
   * again when the outcome is unknown (network failure or a gateway/lb
   * timeout). The key lives in `init.headers`, so the retry is the *same*
   * logical request: a committed first attempt replays its stored response
   * instead of creating a second board/import.
   */
  private async requestIdempotent<T>(
    path: string,
    init: RequestInitLike,
  ): Promise<T> {
    try {
      return await this.request<T>(path, init);
    } catch (error) {
      // The server deliberately keeps these records in progress so the same
      // key cannot duplicate the write. Retrying would only turn the
      // actionable 503 (with the created board id) into a 409, so let the
      // caller recover from the original body.
      if (
        error instanceof ApiError &&
        (error.code === "starter_cleanup_failed" ||
          error.code === "starter_read_failed" ||
          error.code === "board_read_failed")
      ) {
        throw error;
      }
      // TASK-200.6: one immediate extra attempt, deliberately bounded. The UI
      // does not sleep the server's `Retry-After` here. Background hydration
      // separately retries other-board full reads up to four times with
      // 1/2/4 s backoff and also ignores `Retry-After`; a Retry-After-aware
      // read retry remains future-client work.
      if (
        error instanceof ApiError &&
        (error.status === 0 ||
          error.status === 502 ||
          error.status === 503 ||
          error.status === 504)
      ) {
        return this.request<T>(path, init);
      }
      throw error;
    }
  }

  /**
   * Binary variant of `request` (TASK-47 downloads): same token and
   * 401-refresh-retry, but the response body is handed over untouched
   * instead of being parsed as JSON.
   */
  private async requestRaw(
    path: string,
    operation: object = {},
  ): Promise<Response> {
    const send = (): Promise<Response> => {
      const base = this.options.baseUrl ?? apiBaseUrl();
      const headers: Record<string, string> = {};
      if (this.accessToken !== null) {
        headers.Authorization = `Bearer ${this.accessToken}`;
      }
      const fetchImpl = this.options.fetchImpl ?? fetch;
      return clientFetch(
        `${base}${path}`,
        {
          headers,
          credentials: "include",
        },
        { operation, requestType: "file", fetchImpl },
      );
    };
    try {
      let response = await send();
      if (
        response.status === 401 &&
        (this.accessToken !== null || this.getTransientRefreshError() !== null)
      ) {
        if (this.impersonating) {
          this.onAuthLost?.();
          throw new ApiError(401, null);
        }
        const restored = await this.refreshSession(operation);
        if (restored !== null || this.accessToken !== null) {
          response = await send();
        } else {
          const transient = this.getTransientRefreshError();
          if (transient) throw transient;
          this.onAuthLost?.();
        }
      }
      if (!response.ok)
        throw new ApiError(
          response.status,
          null,
          undefined,
          false,
          response.headers.get("x-request-id"),
        );
      return response;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(0, null, undefined, false, failureCode(error));
    }
  }

  /** `request`, keeping the response headers for callers that need them. */
  private async requestWithHeaders<T>(
    path: string,
    init: RequestInitLike = {},
  ): Promise<{ data: T; headers: Headers }> {
    try {
      return await this.attempt<T>(path, init);
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.status === 401 &&
        error.code !== "current_password_invalid" &&
        init.auth !== false
      ) {
        init.assertCurrent?.();
        // TASK-85: a dead view-as token must not be refreshed against the
        // master cookie — hand it to the provider, which leaves view-as.
        if (this.impersonating) {
          this.onAuthLost?.();
          throw error;
        }
        const restored = await this.refreshSession(init.operation ?? init);
        init.assertCurrent?.();
        // `null` with a token present means the refresh was superseded by a
        // login/register (see `sessionEpoch`) — retry with that token.
        if (restored !== null || this.accessToken !== null) {
          return this.attempt<T>(path, init);
        }
        const transient = this.getTransientRefreshError();
        if (transient) throw transient;
        this.onAuthLost?.();
      }
      throw error;
    }
  }

  private async attempt<T>(
    path: string,
    init: RequestInitLike,
  ): Promise<{ data: T; headers: Headers }> {
    const base = this.options.baseUrl ?? apiBaseUrl();
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (init.form === undefined && init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (init.auth !== false && this.accessToken !== null) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }

    const fetchImpl = this.options.fetchImpl ?? fetch;
    // A synchronous throw here is a construction error (bad argument, e.g. a
    // keepalive body past the browser's ~64 KB cap); a rejection is a
    // transport failure. Keeping them apart stops the sync layer from
    // treating the former as "offline" (TASK-86).
    let pending: Promise<Response>;
    try {
      pending = clientFetch(
        `${base}${path}`,
        {
          method: init.method ?? "GET",
          headers,
          body:
            init.form ??
            (init.body === undefined ? undefined : JSON.stringify(init.body)),
          credentials: "include",
          keepalive: init.keepalive === true,
        },
        {
          fetchImpl,
          operation: init.operation ?? init,
          section: init.section,
          requestType: init.form ? "file" : "json",
        },
      );
    } catch (error) {
      throw new ApiError(
        0,
        null,
        error instanceof Error ? error.message : "Request could not be sent",
        true,
      );
    }
    let response: Response;
    try {
      response = await pending;
    } catch (error) {
      throw new ApiError(0, null, undefined, false, failureCode(error));
    }

    const quotaRefused =
      !response.ok && response.headers.get(QUOTA_HEADER) === "1";
    let text: string;
    try {
      text = await readBody(response, "text");
    } catch (error) {
      throw new ApiError(
        quotaRefused || response.status === 429 ? response.status : 0,
        null,
        undefined,
        false,
        response.headers.get("x-request-id") ?? failureCode(error),
        quotaRefused,
      );
    }
    let parsed: unknown = undefined;
    if (text !== "") {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new ApiError(
          response.status,
          null,
          "Invalid JSON from the API",
          false,
          response.headers.get("x-request-id"),
          quotaRefused,
        );
      }
    }
    if (!response.ok)
      throw new ApiError(
        response.status,
        parsed,
        undefined,
        false,
        response.headers.get("x-request-id"),
        quotaRefused,
      );
    return { data: parsed as T, headers: response.headers };
  }
}

/**
 * The app-wide client. Components never construct their own: one instance
 * owns the access token and the shared refresh promise.
 */
export const api = new ApiClient();

/** Opaque cursor + bound query for the paginated endpoints. */
function pageQuery(
  cursor?: string,
  limit?: number,
  extra?: Record<string, string | undefined>,
): string {
  const params = new URLSearchParams();
  if (cursor) params.set("cursor", cursor);
  if (limit !== undefined) params.set("limit", String(limit));
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value !== undefined && value !== "") params.set(key, value);
  }
  const query = params.toString();
  return query === "" ? "" : `?${query}`;
}
