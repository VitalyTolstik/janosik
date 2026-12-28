import assert from "node:assert/strict";
import { test } from "node:test";
import { URL } from "node:url";

import {
  API_ERROR_CODES,
  ATTENTION_NOTIFICATION_TYPES,
  USER_DATA_EXPORT_STATUSES,
} from "../shared/src/api.ts";
import { BOARD_TEMPLATE_IDS } from "../shared/src/board-templates.ts";
import {
  OpenApiLintError,
  lintSpec,
  validateOpenApi,
} from "./validate-openapi.mjs";

test("the published contract is valid OpenAPI 3.1", async () => {
  const { spec, operationIds } = await validateOpenApi();
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(operationIds.length >= 40);
  assert.equal(new Set(operationIds).size, operationIds.length);
});

test("keeps CreateBoardRequest in sync with the first-run template catalog", async () => {
  const { spec } = await validateOpenApi();
  const schema = spec.components.schemas.CreateBoardRequest;
  assert.deepEqual(schema.properties.template.enum, [
    ...BOARD_TEMPLATE_IDS,
    "starter",
  ]);
  assert.match(schema.properties.templateLocale.description, /any template/i);
  assert.equal(
    schema.properties.templateDate.pattern,
    "^\\d{4}-\\d{2}-\\d{2}$",
  );
  assert.equal(schema.properties.templateUtcOffsetMinutes.minimum, -840);
  assert.equal(schema.properties.templateUtcOffsetMinutes.maximum, 840);
});

test("publishes the same error codes as the shared contract and describes token PATCH", async () => {
  const { spec } = await validateOpenApi();
  const { ApiErrorCode, UpdateUserTokenRequest } = spec.components.schemas;
  assert.deepEqual(ApiErrorCode.enum, [...API_ERROR_CODES]);
  assert.ok(ApiErrorCode.enum.includes("agent_session_required"));
  assert.ok(ApiErrorCode.enum.includes("agent_session_stale"));
  assert.deepEqual(Object.keys(UpdateUserTokenRequest.properties).sort(), [
    "boardId",
    "journalRead",
    "name",
    "rateLimitPerMinute",
    "readOnly",
    "scopePreset",
    "trustedCi",
  ]);
  assert.equal(UpdateUserTokenRequest.properties.journalRead.type, "boolean");
  assert.match(UpdateUserTokenRequest.description, /`expiresAt` are stripped/);
  assert.match(
    UpdateUserTokenRequest.properties.scopePreset.description,
    /Updates the existing token's capability preset/,
  );
  const patch = spec.paths["/users/me/tokens/{tokenId}"].patch;
  assert.equal(
    patch.responses[409].content["application/json"].schema.allOf[1].properties
      .code.const,
    "token_revoked",
  );
});

test("publishes board-read backpressure as retryable with Retry-After", async () => {
  const { spec } = await validateOpenApi();
  const { ApiErrorCode } = spec.components.schemas;
  assert.ok(ApiErrorCode.enum.includes("board_read_busy"));
  assert.ok(ApiErrorCode.enum.includes("board_read_timeout"));
  assert.match(
    spec.components.headers["Retry-After"].description,
    /board_read_busy.*board_read_timeout/,
  );
  const unavailable = spec.components.responses.BoardReadUnavailable;
  assert.ok(unavailable.headers["Retry-After"]);
  assert.match(unavailable.description, /board_read_busy/);
  assert.match(unavailable.description, /board_read_timeout/);
  const getBoard = spec.paths["/boards/{boardId}"].get;
  assert.ok(getBoard.responses["304"]);
  assert.ok(getBoard.responses["503"]);
  assert.match(
    getBoard.responses["304"].headers["Cache-Control"]["$ref"],
    /PrivateNoStore/,
  );
});

test("keeps the attention type enum in sync with the shared contract", async () => {
  const { spec } = await validateOpenApi();
  const { AttentionNotification } = spec.components.schemas;
  assert.deepEqual(AttentionNotification.properties.type.enum, [
    ...ATTENTION_NOTIFICATION_TYPES,
  ]);
  assert.ok(
    AttentionNotification.properties.type.enum.includes("card.assigned"),
  );
});

test("describes ScopePreset as editable by the owner in a browser session", async () => {
  const { spec } = await validateOpenApi();
  const { ScopePreset } = spec.components.schemas;
  assert.doesNotMatch(ScopePreset.description, /\bimmutab\w*\b/i);
  assert.match(
    ScopePreset.description,
    /owner may change it in a browser session/,
  );
  assert.match(ScopePreset.description, /never raises the board role/);
  assert.match(ScopePreset.description, /readOnly: true.*effective `observer`/);
});

test("describes browser-only, PAT-only, and shared board operations", async () => {
  const { spec } = await validateOpenApi();
  const { paths } = spec;
  const sessionOnly = [{ browserSession: [] }];
  for (const operation of [
    paths["/agents/overview"].get,
    paths["/boards/{boardId}/agent-policy"].get,
    paths["/boards/{boardId}/agent-policy"].patch,
    paths["/boards/{boardId}/approvals/{approvalId}/decision"].post,
    paths["/boards/{boardId}/agents/pause"].post,
    paths["/boards/{boardId}/agents/resume"].post,
    paths["/boards/{boardId}/members/me"].delete,
    paths["/users/me/tokens/{tokenId}"].patch,
  ]) {
    assert.deepEqual(operation.security, sessionOnly, operation.operationId);
  }
  for (const operation of [
    paths["/boards/{boardId}/approvals"].post,
    paths["/boards/{boardId}/agent-sessions"].post,
    paths["/boards/{boardId}/agent-sessions/{sessionId}/heartbeat"].post,
  ]) {
    assert.deepEqual(
      operation.security,
      [{ personalApiToken: [] }],
      operation.operationId,
    );
  }
  const revert = paths["/boards/{boardId}/runs/{runId}/revert"].post;
  assert.deepEqual(revert.security, [
    { browserSession: [] },
    { personalApiToken: [] },
  ]);
  assert.match(revert.description, /dryRun: true/);
  assert.match(revert.description, /pat_forbidden/);
  assert.match(
    revert.description,
    /PAT may call this operation only with `dryRun: true`/,
  );
  assert.match(
    revert.description,
    /`dryRun` is false or omitted, applying the revert requires a board\s+`ADMIN` browser session and a PAT receives `403 pat_forbidden`/,
  );
  assert.equal(
    paths["/boards/{boardId}/plans/apply"].post.operationId,
    "applyPlan",
  );
  assert.equal(paths["/plans/apply"], undefined);
});

test("documents card PATCH on the card and keeps context read-only", async () => {
  const { spec } = await validateOpenApi();
  const card = spec.paths["/boards/{boardId}/cards/{cardId}"];
  const context = spec.paths["/boards/{boardId}/cards/{cardId}/context"];
  assert.equal(card.get.operationId, "getBoardCardDetail");
  assert.equal(card.patch.operationId, "patchCardIntent");
  assert.equal(
    card.patch.requestBody.content["application/json"].schema.$ref,
    "#/components/schemas/PatchCardIntentRequest",
  );
  assert.equal(context.get.operationId, "getCardIntentContext");
  assert.equal(context.patch, undefined);
});

test("exposes the agent session header on card, restore and approval writes", async () => {
  const { spec } = await validateOpenApi();
  const { paths } = spec;
  const header = spec.components.parameters.AgentSession;
  assert.equal(header.in, "header");
  assert.equal(header.name, "X-Agent-Session");
  assert.equal(header.required, false);
  assert.match(header.description, /AGENT_REQUIRE_SESSION/);
  for (const operation of [
    paths["/boards/{boardId}/cards/{cardId}"].patch,
    paths["/boards/{boardId}/cards/{cardId}/claim"].post,
    paths["/boards/{boardId}/cards/{cardId}/move"].post,
    paths["/boards/{boardId}/deleted/{itemType}/{itemId}/restore"].post,
    paths["/boards/{boardId}/approvals"].post,
    paths["/boards/{boardId}/approvals/{approvalId}/cancel"].post,
  ]) {
    assert.ok(
      operation.parameters?.some(
        (parameter) =>
          parameter.$ref === "#/components/parameters/AgentSession",
      ),
      operation.operationId,
    );
  }
});

test("paginates connection diagnostics with an optional opaque cursor", async () => {
  const { spec } = await validateOpenApi();
  const logs = spec.paths["/agent-diagnostics/logs"].get;
  const cursor = logs.parameters.find(
    (parameter) => parameter.name === "cursor",
  );
  const page = logs.responses[200].content["application/json"].schema;
  assert.equal(cursor.in, "query");
  assert.equal(cursor.required, false);
  assert.equal(cursor.schema.$ref, "#/components/schemas/OwnJournalCursor");
  assert.equal(page.properties.nextCursor.$ref, cursor.schema.$ref);
  assert.equal(
    spec.components.schemas.OwnJournalCursor.pattern,
    "^[A-Za-z0-9_-]{66}$",
  );
  assert.deepEqual(page.required, ["records"]);
  assert.equal(page.properties.records.maxItems, 50);
});

test("requires workflow arrays, allows global transitions and accepts a workflow reset", async () => {
  const { spec } = await validateOpenApi();
  const { BoardWorkflow, WorkflowId, WorkflowTransition } =
    spec.components.schemas;
  const { initialColumnId, doneColumnIds, transitions } =
    BoardWorkflow.properties;
  assert.deepEqual(BoardWorkflow.required, [
    "schemaVersion",
    "enabled",
    "doneColumnIds",
    "transitions",
  ]);
  assert.equal(initialColumnId.$ref, "#/components/schemas/WorkflowId");
  assert.equal(WorkflowId.type, "string");
  assert.equal(doneColumnIds.uniqueItems, true);
  assert.equal(doneColumnIds.maxItems, 12);
  assert.equal(transitions.maxItems, 200);
  assert.equal(BoardWorkflow.if.properties.enabled.const, true);
  const active = BoardWorkflow.then.properties.transitions.contains;
  // Omitting enabled selects its default, true.
  assert.equal(active.properties.enabled.const, true);
  assert.equal(active.required, undefined);
  assert.equal(WorkflowTransition.properties.enabled.default, true);
  assert.equal(
    transitions.items.$ref,
    "#/components/schemas/WorkflowTransition",
  );
  assert.deepEqual(WorkflowTransition.required, [
    "id",
    "fromColumnId",
    "toColumnId",
  ]);
  const { fromColumnId, toColumnId } = WorkflowTransition.properties;
  assert.deepEqual(fromColumnId.oneOf, [initialColumnId, { type: "null" }]);
  assert.equal(toColumnId.$ref, initialColumnId.$ref);
  const action = spec.components.schemas.ActionSetBoardWorkflow.allOf[1];
  assert.deepEqual(action.properties.workflow.oneOf, [
    { $ref: "#/components/schemas/BoardWorkflow" },
    { type: "null" },
  ]);
  assert.ok(!action.required.includes("workflow"));
});

test("requires the run preimages object even when the caller cannot see snapshots", async () => {
  const { spec } = await validateOpenApi();
  const { RunDetail, RevertPreview } = spec.components.schemas;
  assert.deepEqual(RunDetail.required, ["run", "commands", "preimages"]);
  assert.equal(RunDetail.properties.preimages.type, "object");
  assert.ok(!RevertPreview.required.includes("diff"));
});

test("states that relative share expiry takes precedence and absolute expiry is still validated", async () => {
  const { spec } = await validateOpenApi();
  const { expiresAt, expiresInHours } =
    spec.components.schemas.CreateShareRequest.properties;
  assert.equal(expiresAt.format, "date-time");
  assert.match(
    expiresAt.description,
    /must be ISO-8601, including when\s+expiresInHours is present/,
  );
  assert.match(expiresInHours.description, /takes precedence over expiresAt/);
});

test("publishes the public auth config and password recovery contracts", async () => {
  const { spec } = await validateOpenApi();
  const { AuthConfig } = spec.components.schemas;
  const config = spec.paths["/auth/config"].get;
  assert.deepEqual(config.security, []);
  assert.equal(
    config.responses[200].content["application/json"].schema.$ref,
    "#/components/schemas/AuthConfig",
  );
  assert.deepEqual(AuthConfig.required, [
    "allowRegistration",
    "allowPublicShares",
    "docsBaseUrl",
    "limits",
  ]);
  assert.deepEqual(AuthConfig.properties.docsBaseUrl.type, ["string", "null"]);
  assert.deepEqual(AuthConfig.properties.limits.required, [
    "boards",
    "importBytes",
  ]);

  for (const [path, limit] of [
    ["/auth/password/reset/request", "3 requests per hour per IP"],
    ["/auth/password/reset/confirm", "10 requests per minute per IP"],
  ]) {
    const { security, description, responses } = spec.paths[path].post;
    assert.deepEqual(security, []);
    assert.ok(description.includes(limit));
    assert.equal(
      responses[200].content["application/json"].schema.$ref,
      "#/components/schemas/StatusOk",
    );
    assert.ok(responses[429]);
  }
});

test("documents the responses for previews, permanent share removal and heartbeat", async () => {
  const { spec } = await validateOpenApi();
  const preview = spec.paths["/boards/import"].post;
  assert.deepEqual(
    preview.parameters.find((p) => p.name === "dryRun").schema.enum,
    ["1", "true", "0", "false"],
  );
  assert.equal(
    preview.responses[200].content["application/json"].schema.$ref,
    "#/components/schemas/BoardImportPreview",
  );
  assert.equal(
    preview.responses[201].content["application/json"].schema.type,
    "array",
  );
  const remove =
    spec.paths["/boards/{boardId}/shares/{shareId}/permanent"].delete;
  assert.equal(remove.responses[400].$ref, "#/components/responses/BadRequest");
  assert.match(remove.description, /Only revoked shares can be deleted/);
  const heartbeat =
    spec.paths["/boards/{boardId}/agent-sessions/{sessionId}/heartbeat"].post;
  assert.deepEqual(Object.keys(heartbeat.responses), [
    "200",
    "400",
    "401",
    "403",
    "404",
    "429",
  ]);
});

test("keeps the account-export status enum in sync with the shared contract", async () => {
  const { spec } = await validateOpenApi();
  const { UserDataExport } = spec.components.schemas;
  assert.deepEqual(UserDataExport.properties.status.enum, [
    ...USER_DATA_EXPORT_STATUSES,
  ]);
  assert.match(UserDataExport.properties.status.description, /expired/);
  assert.match(UserDataExport.properties.status.description, /seven-day/);

  const download = spec.paths["/users/me/export/{exportId}/download"].get;
  assert.equal(
    download.responses[413].$ref,
    "#/components/responses/PayloadTooLarge",
  );
  assert.match(
    download.description,
    /This export exceeds the account bundle limit/,
  );
  assert.equal(download.responses[410].$ref, "#/components/responses/Gone");
  assert.match(spec.components.responses.Gone.description, /410 gone/);

  const latest = spec.paths["/users/me/export/latest"].get;
  assert.doesNotMatch(latest.summary, /unexpired/i);
  assert.match(latest.description, /status: "expired"/);
});

test("lint catches a duplicate operationId", async () => {
  const { spec } = await validateOpenApi();
  const copy = globalThis.structuredClone(spec);
  const [first, second] = Object.values(copy.paths).filter(
    (pathItem) => pathItem.get,
  );
  second.get.operationId = first.get.operationId;
  const problems = lintSpec(copy);
  assert.ok(
    problems.some((problem) => problem.includes("duplicate operationId")),
  );
});

test("lint catches an unresolved local ref", async () => {
  const { spec } = await validateOpenApi();
  const copy = globalThis.structuredClone(spec);
  copy.paths["/missing"] = {
    get: {
      operationId: "missingOperation",
      summary: "Missing",
      description: "Missing.",
      tags: ["Boards"],
      responses: {
        200: { $ref: "#/components/responses/DoesNotExist" },
      },
    },
  };
  const problems = lintSpec(copy);
  assert.ok(problems.some((problem) => problem.includes("unresolved $ref")));
});

test("lint catches an undeclared path parameter", async () => {
  const { spec } = await validateOpenApi();
  const copy = globalThis.structuredClone(spec);
  copy.paths["/boards/{missingId}/x"] = {
    get: {
      operationId: "undeclaredPathParam",
      summary: "Undeclared",
      description: "Undeclared parameter.",
      tags: ["Boards"],
      responses: {
        200: { description: "OK" },
      },
    },
  };
  const problems = lintSpec(copy);
  assert.ok(
    problems.some((problem) =>
      problem.includes('path parameter "missingId" is not declared'),
    ),
  );
});

test("schema validation rejects a malformed document", async () => {
  await assert.rejects(
    () =>
      validateOpenApi({
        openapi: "3.1.0",
        info: { title: "Broken", version: "1" },
        paths: "not-an-object",
      }),
    (error) => error instanceof OpenApiLintError,
  );
});

test("a docs origin can never become the default API destination", async () => {
  const { spec } = await validateOpenApi();
  assert.equal(spec.servers.length, 1);
  const [server] = spec.servers;
  assert.match(server.variables.host.default, /\.invalid$/);
  for (const host of ["board-a.example.org", "board-b.example.org:8443"]) {
    const url = new URL(
      server.url.replace("{host}", host) + "/auth/config",
      "https://docs.example.org/",
    );
    assert.equal(url.href, "https://" + host + "/api/v1/auth/config");
  }
});

test("requires a card edit and excludes board lifecycle commands", async () => {
  const { spec } = await validateOpenApi();
  const { PatchCardIntentRequest, ActionLegacy } = spec.components.schemas;
  const patch = PatchCardIntentRequest.allOf[1];
  assert.deepEqual(
    patch.anyOf.map((item) => item.required),
    [["title"], ["description"]],
  );
  const title = new RegExp(patch.properties.title.pattern);
  assert.equal(title.test("  \t\n"), false);
  assert.equal(title.test(" Задача "), true);
  const legacy = ActionLegacy.properties.type.enum;
  assert.ok(legacy.includes("RESTORE_CARD"));
  for (const action of [
    "ADD_BOARD",
    "REMOVE_BOARD",
    "RESTORE_BOARD",
    "IMPORT_BOARDS",
  ]) {
    assert.ok(!legacy.includes(action), action);
  }
});
