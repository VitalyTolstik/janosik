import { replayCommand, commitCommandBatch } from "@/common/journal-commands";
import { currentJournalCapture } from "@/common/request-context";
import {
  JournalLinks,
  storedCommandLinks,
  noteEntity,
} from "@/common/journal-entities";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Role } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import type {
  ActorType,
  ApprovalPlan,
  BoardAction,
  CardClaimIntentResponse,
  CardContextDto,
  CardIntentResponse,
  CardMoveIntentResponse,
  CommandResponse,
  EntityVersions,
} from "@janosik/shared";
import {
  CLAIM_LEASE_DEFAULT_MS,
  CLAIM_LEASE_MAX_MS,
  CLAIM_LEASE_MIN_MS,
  workflowDoneColumnIds,
} from "@janosik/shared";

import type { RequestAttribution } from "@/auth/request-attribution";
import type { AuthPrincipal } from "@/auth/auth-principal";
import { PrismaService } from "@/common/prisma/prisma.service";
import type { CreateCommandDto } from "./dto/create-command.dto";
import {
  ClaimCardIntentDto,
  MoveCardIntentDto,
  PatchCardIntentDto,
} from "./dto/card-intent.dto";
import { CommandsService } from "./commands.service";
import { commandDetailMap } from "./command-detail-store";
import { loadTargetedBoardAggregate } from "./targeted-board";

/** The authenticated caller attributes the command transport resolved. */
export interface CardIntentActor {
  actorId: string;
  actorType: ActorType;
  actorRole: Role;
  attribution: RequestAttribution;
  principal?: AuthPrincipal;
  approvalId?: string;
}

/** A stored command, narrowed to what an intent replay needs. */
interface StoredIntentCommand {
  touches: string[];
  boardId: string;
  actorId: string;
  payload: Prisma.JsonValue;
  result: Prisma.JsonValue;
  runId: string | null;
}

interface ReplayedCommand {
  response: CommandResponse;
  action: Record<string, unknown>;
}

/**
 * TASK-200.7: card intents are the agent path that does not need a board
 * aggregate. Each one resolves the card (and, for a move, the source and
 * destination column order only) with `loadTargetedBoardAggregate`, builds the
 * same reducer action the command log uses, and applies it through
 * `CommandsService` with the `targeted` loader. Idempotency, approvals, agent
 * policy, WIP/workflow, run pre-images and the SSE command log therefore stay
 * on one code path.
 *
 * An exact retry is answered from the stored command before the server-derived
 * action is rebuilt. Claim recomputes `leaseUntil`, move recomputes the source
 * index and patch may race a foreign description edit; without this lookup the
 * same `commandId` would look like a different payload (or a stale
 * precondition) instead of the idempotent replay it is.
 */
@Injectable()
export class CardIntentsService {
  /**
   * TASK-200.7: identical concurrent retries are queued per
   * `(board, commandId)` in this process. The second call then finds the
   * stored command/fingerprint instead of racing the first into a derived
   * payload conflict. Entries are only live requests and are deleted after
   * the queue drains, so the map stays bounded by concurrency.
   */
  private readonly intentChains = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly commands: CommandsService,
  ) {}

  /** Small card context: one card, its column order and the board shell. */
  async context(boardId: string, cardId: string): Promise<CardContextDto> {
    const loaded = await this.load(boardId, cardId, { index: true });
    const card = loaded.cards[0];
    if (card === undefined) throw new NotFoundException("Card not found");
    const aggregate = loaded.board;
    const column =
      aggregate.columns.find((entry) => entry.cardIds.includes(cardId)) ?? null;
    const seq = await this.commands.latestSeq(boardId);
    return {
      boardId,
      card: aggregate.cards[cardId]!,
      columnId: column?.id ?? null,
      cardIndex:
        column === null ? null : Math.max(0, column.cardIds.indexOf(cardId)),
      columns: aggregate.columns.map((entry) => ({
        id: entry.id,
        title: entry.title,
      })),
      doneColumnIds: workflowDoneColumnIds(aggregate),
      ...(aggregate.workflow !== undefined
        ? { workflow: aggregate.workflow }
        : {}),
      seq,
      versions: loaded.versions,
    };
  }

  claim(
    boardId: string,
    cardId: string,
    dto: ClaimCardIntentDto,
    actor: CardIntentActor,
  ): Promise<CardClaimIntentResponse> {
    return this.serialize(boardId, dto.commandId, () =>
      this.claimUnlocked(boardId, cardId, dto, actor),
    );
  }

  private async claimUnlocked(
    boardId: string,
    cardId: string,
    dto: ClaimCardIntentDto,
    actor: CardIntentActor,
  ): Promise<CardClaimIntentResponse> {
    const fingerprint = this.intentFingerprint(
      "CLAIM_CARD",
      boardId,
      cardId,
      actor.actorId,
      dto,
    );
    const release = dto.release === true;
    const duration = Math.min(
      Math.max(dto.leaseMs ?? CLAIM_LEASE_DEFAULT_MS, CLAIM_LEASE_MIN_MS),
      CLAIM_LEASE_MAX_MS,
    );
    const replay = await this.replay(
      boardId,
      cardId,
      actor.actorId,
      dto.commandId,
      "CLAIM_CARD",
      fingerprint,
      (payload) => {
        if ((payload.claimedBy ?? null) !== (release ? null : actor.actorId)) {
          return false;
        }
        if (release) return payload.leaseUntil == null;
        const at = payload.at;
        const leaseUntil = payload.leaseUntil;
        return (
          typeof at === "number" &&
          typeof leaseUntil === "number" &&
          Math.abs(leaseUntil - at - duration) <= 1
        );
      },
    );
    if (replay !== null) {
      return this.claimResponse(
        replay.response,
        boardId,
        cardId,
        replay.action,
      );
    }

    // Only the card matters for a claim; no board-wide order is read.
    const versions = await this.cardVersion(boardId, cardId);
    const leaseUntil = release ? null : Date.now() + duration;
    const claimedBy = release ? null : actor.actorId;
    const response = await this.apply(
      boardId,
      actor,
      dto,
      {
        type: "CLAIM_CARD",
        boardId,
        at: Date.now(),
        cardId,
        claimedBy,
        leaseUntil,
      } as BoardAction,
      versions,
      fingerprint,
    );
    return this.claimResponse(response, boardId, cardId);
  }

  move(
    boardId: string,
    cardId: string,
    dto: MoveCardIntentDto,
    actor: CardIntentActor,
  ): Promise<CardMoveIntentResponse> {
    return this.serialize(boardId, dto.commandId, () =>
      this.moveUnlocked(boardId, cardId, dto, actor),
    );
  }

  private async moveUnlocked(
    boardId: string,
    cardId: string,
    dto: MoveCardIntentDto,
    actor: CardIntentActor,
  ): Promise<CardMoveIntentResponse> {
    const fingerprint = this.intentFingerprint(
      "MOVE_CARD",
      boardId,
      cardId,
      actor.actorId,
      dto,
    );
    const replay = await this.replay(
      boardId,
      cardId,
      actor.actorId,
      dto.commandId,
      "MOVE_CARD",
      fingerprint,
      // A genuinely fingerprint-less row did not store the requested
      // position separately from the clamped action index, so only the
      // destination can be verified. v1/v2 hashes cover the position exactly.
      (payload) =>
        dto.toColumnId === undefined || payload.toColumnId === dto.toColumnId,
    );
    if (replay !== null) {
      return this.moveResponse(replay.response, boardId, cardId, {
        fromColumnId: String(replay.action.fromColumnId ?? ""),
        toColumnId: String(replay.action.toColumnId ?? ""),
        toIndex: Number(replay.action.toIndex ?? 0),
      });
    }

    // The source and destination column orders are the only card lists a
    // move needs. The card version pinned below makes a concurrent move of
    // this same card a `409`; moving another card in either column is not a
    // conflict.
    const loaded = await this.load(boardId, cardId, {
      index: true,
      indexColumnIds:
        dto.toColumnId !== undefined ? [dto.toColumnId] : undefined,
    });
    const card = loaded.cards[0];
    if (card === undefined) throw new NotFoundException("Card not found");
    noteEntity("card", card.id, "target", boardId, card.issueKey ?? undefined);
    const archived = aggregateArchived(loaded.board, cardId);
    const source = loaded.board.columns.find((column) =>
      column.cardIds.includes(cardId),
    );
    if (archived) {
      throw new BadRequestException("Card is archived and cannot be moved");
    }
    if (source === undefined) {
      throw new BadRequestException(
        "Card is not in a live column and cannot be moved",
      );
    }
    const destinationId = dto.toColumnId ?? source.id;
    const destination = loaded.board.columns.find(
      (column) => column.id === destinationId,
    );
    if (destination === undefined) {
      throw new NotFoundException(`Column ${destinationId} not found`);
    }
    // Within one column the card's own slot does not count.
    const slots =
      destination.id === source.id
        ? destination.cardIds.length - 1
        : destination.cardIds.length;
    const toIndex =
      dto.position !== undefined ? Math.min(dto.position, slots) : slots;
    const action = {
      type: "MOVE_CARD",
      boardId,
      at: Date.now(),
      cardId,
      fromColumnId: source.id,
      fromIndex: Math.max(0, source.cardIds.indexOf(cardId)),
      toColumnId: destination.id,
      toIndex,
    } as BoardAction;
    const response = await this.apply(
      boardId,
      actor,
      dto,
      action,
      loaded.versions,
      fingerprint,
    );
    return this.moveResponse(response, boardId, cardId, {
      fromColumnId: source.id,
      toColumnId: destination.id,
      toIndex,
    });
  }

  async patch(
    boardId: string,
    cardId: string,
    dto: PatchCardIntentDto,
    actor: CardIntentActor,
  ): Promise<CardIntentResponse> {
    if (dto.title === undefined && dto.description === undefined) {
      throw new BadRequestException({
        message: "Pass title and/or description.",
        field: "title",
      });
    }
    return this.serialize(boardId, dto.commandId, () =>
      this.patchUnlocked(boardId, cardId, dto, actor),
    );
  }

  private async patchUnlocked(
    boardId: string,
    cardId: string,
    dto: PatchCardIntentDto,
    actor: CardIntentActor,
  ): Promise<CardIntentResponse> {
    const fingerprint = this.intentFingerprint(
      "UPDATE_CARD",
      boardId,
      cardId,
      actor.actorId,
      dto,
    );
    const replay = await this.replay(
      boardId,
      cardId,
      actor.actorId,
      dto.commandId,
      "UPDATE_CARD",
      fingerprint,
      (payload) =>
        // Legacy rows did not store `expectedDescription`; a compare-and-set
        // we cannot verify is refused rather than replayed unsafely.
        dto.expectedDescription === undefined &&
        (dto.title === undefined || payload.title === dto.title) &&
        (dto.description === undefined ||
          payload.description === dto.description),
    );
    if (replay !== null)
      return this.patchResponse(replay.response, boardId, cardId);

    const loaded = await this.load(boardId, cardId, {});
    const card = loaded.cards[0];
    if (card === undefined) throw new NotFoundException("Card not found");
    noteEntity("card", card.id, "target", boardId, card.issueKey ?? undefined);
    if (
      dto.expectedDescription !== undefined &&
      (card.description ?? "") !== dto.expectedDescription
    ) {
      throw new ConflictException({
        message: "Card description changed since it was read",
        code: "version_conflict",
        conflict: "version",
        field: "description",
        currentVersion: await this.commands.latestSeq(boardId),
        versions: loaded.versions,
      });
    }
    const response = await this.apply(
      boardId,
      actor,
      dto,
      {
        type: "UPDATE_CARD",
        boardId,
        at: Date.now(),
        cardId,
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description }
          : {}),
      } as BoardAction,
      loaded.versions,
      fingerprint,
    );
    return this.patchResponse(response, boardId, cardId);
  }

  private async claimResponse(
    response: CommandResponse,
    boardId: string,
    cardId: string,
    storedAction?: Record<string, unknown>,
  ): Promise<CardClaimIntentResponse> {
    const fresh = await this.cardSnapshot(boardId, cardId);
    // A replay reports what that command actually applied, not the claim a
    // foreign release/claim may have put on the card since.
    const claimedBy =
      storedAction === undefined
        ? (fresh?.card.claimedBy ?? null)
        : ((storedAction.claimedBy as string | null | undefined) ?? null);
    const leaseUntil =
      storedAction === undefined
        ? (fresh?.card.leaseUntil ?? null)
        : ((storedAction.leaseUntil as number | null | undefined) ?? null);
    return {
      ...response,
      ...(fresh !== null ? { card: fresh.card } : {}),
      columnId: fresh?.columnId ?? null,
      claimedBy,
      leaseUntil,
      results: [response],
    };
  }

  private async moveResponse(
    response: CommandResponse,
    boardId: string,
    cardId: string,
    action: {
      fromColumnId: string;
      toColumnId: string;
      toIndex: number;
    },
  ): Promise<CardMoveIntentResponse> {
    // The applied action already names the final column/index; only the card
    // payload and the destination title are needed afterwards. No second
    // column-index scan.
    const fresh = await this.cardSnapshot(boardId, cardId);
    const destination = fresh?.columns.find(
      (column) => column.id === action.toColumnId,
    );
    return {
      ...response,
      ...(fresh !== null ? { card: fresh.card } : {}),
      columnId: action.toColumnId,
      fromColumnId: action.fromColumnId,
      toColumnId: action.toColumnId,
      toIndex: action.toIndex,
      columnTitle: destination?.title ?? "",
      results: [response],
    };
  }

  private async patchResponse(
    response: CommandResponse,
    boardId: string,
    cardId: string,
  ): Promise<CardIntentResponse> {
    const fresh = await this.cardSnapshot(boardId, cardId);
    return {
      ...response,
      ...(fresh !== null ? { card: fresh.card } : {}),
      columnId: fresh?.columnId ?? null,
      results: [response],
    };
  }

  /**
   * The current card for a normal response. A stored-command replay may run
   * after the card/board was deleted; that is not a reason to turn the replay
   * into a 404, so callers receive `null` and omit the optional card.
   */
  private async cardSnapshot(
    boardId: string,
    cardId: string,
  ): Promise<{
    card: CardContextDto["card"];
    columnId: string | null;
    columns: CardContextDto["columns"];
  } | null> {
    let loaded;
    try {
      loaded = await this.load(boardId, cardId, {});
    } catch (error) {
      if (error instanceof NotFoundException) return null;
      throw error;
    }
    const card = loaded.board.cards[cardId];
    if (card === undefined) return null;
    const column =
      loaded.board.columns.find((entry) => entry.cardIds.includes(cardId)) ??
      null;
    return {
      card,
      columnId: column?.id ?? null,
      columns: loaded.board.columns.map((entry) => ({
        id: entry.id,
        title: entry.title,
      })),
    };
  }

  /**
   * An exact retry returns the stored result before a server-derived action
   * or a stale-description precondition is evaluated. v2 and bare v1 hashes
   * must match the full intent; only genuinely fingerprint-less rows use the
   * older action/card/actor semantic bridge.
   */
  private async replay(
    boardId: string,
    cardId: string,
    actorId: string,
    commandId: string | undefined,
    type: BoardAction["type"],
    fingerprint: string,
    legacyMatches: (payload: Record<string, unknown>) => boolean,
  ): Promise<ReplayedCommand | null> {
    if (commandId === undefined) return null;
    const row = (await this.prisma.command.findFirst({
      where: { id: commandId },
      select: {
        boardId: true,
        actorId: true,
        touches: true,
        payload: true,
        result: true,
        runId: true,
      },
    })) as StoredIntentCommand | null;
    if (row === null) return null;
    if (row.boardId !== boardId) {
      throw new ConflictException({
        message: "commandId already used on another board",
        field: "commandId",
        code: "id_conflict",
        conflict: "id",
      });
    }
    const detailMap = await commandDetailMap(this.prisma, boardId, [commandId]);
    const details = asRecord(detailMap.get(commandId) ?? null);
    const payload = asRecord(row.payload);
    const storedFingerprint = details?.intentFingerprint;
    // `2b175874` wrote the same hash JSON without the `v2:` prefix, so a bare
    // hash still proves the full intent exactly. Only genuinely fingerprint-
    // less/unknown rows use the weaker semantic bridge.
    const fingerprintMatches =
      typeof storedFingerprint === "string"
        ? storedFingerprint === fingerprint ||
          storedFingerprint === fingerprint.slice(3)
        : row.actorId === actorId && legacyMatches(payload ?? {});
    if (
      payload === null ||
      payload.type !== type ||
      payload.cardId !== cardId ||
      !fingerprintMatches
    ) {
      throw new ConflictException({
        message: "commandId already used with a different payload",
        field: "commandId",
        code: "idempotency_conflict",
      });
    }
    const result = asRecord(row.result);
    if (result === null || typeof result.seq !== "number") return null;
    const capture = currentJournalCapture();
    if (capture) {
      replayCommand(type, commandId);
      storedCommandLinks(new JournalLinks(capture.entities), boardId, {
        ...row,
        id: commandId,
      });
      commitCommandBatch();
    }
    return {
      action: payload,
      response: {
        ...(result as unknown as CommandResponse),
        ...(row.runId !== null ? { runId: row.runId } : {}),
      },
    };
  }

  /**
   * Serialize identical `(board, commandId)` requests inside this process.
   * A concurrent identical retry then waits for the first write and reads its
   * stored result instead of racing the server-derived action. Different
   * intents under the same key still see the stored fingerprint and answer
   * `409 idempotency_conflict`.
   */
  private async serialize<T>(
    boardId: string,
    commandId: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (commandId === undefined) return run();
    const key = `${boardId}:${commandId}`;
    const previous = this.intentChains.get(key);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = (previous ?? Promise.resolve())
      .catch(() => {})
      .then(() => gate);
    this.intentChains.set(key, tail);
    try {
      if (previous !== undefined) await previous.catch(() => {});
      return await run();
    } finally {
      release();
      if (this.intentChains.get(key) === tail) this.intentChains.delete(key);
    }
  }

  /**
   * Stable hash of the client intent, including field presence. Server-derived
   * fields (lease expiry, source index, resolved destination) and version pins
   * are deliberately absent: a retry may refresh `ifMatchVersions` after a
   * conflict and must still replay the write that already committed. The
   * authenticated actor is part of the intent, so another user cannot read
   * back someone else’s stored claim/move/patch by reusing its key.
   */
  private intentFingerprint(
    type: BoardAction["type"],
    boardId: string,
    cardId: string,
    actorId: string,
    dto: ClaimCardIntentDto | MoveCardIntentDto | PatchCardIntentDto,
  ): string {
    const keys =
      type === "CLAIM_CARD"
        ? (["release", "leaseMs"] as const)
        : type === "MOVE_CARD"
          ? (["toColumnId", "position"] as const)
          : (["title", "description", "expectedDescription"] as const);
    const record = dto as Record<string, unknown>;
    const intent = {
      schemaVersion: 1,
      type,
      boardId,
      cardId,
      actorId,
      fields: Object.fromEntries(
        keys.map((key) => [
          key,
          Object.hasOwn(record, key)
            ? { present: true, value: canonicalJson(record[key]) }
            : { present: false },
        ]),
      ),
    };
    // v2 binds the actor and field presence. Rows with v1 (or no prefix) are
    // older branch deployments and fall back to the semantic matcher.
    return `v2:${createHash("sha256").update(JSON.stringify(intent)).digest("hex")}`;
  }

  private async cardVersion(
    boardId: string,
    cardId: string,
  ): Promise<EntityVersions> {
    const row = await this.prisma.card.findFirst({
      where: { id: cardId, column: { boardId }, deletedAt: null },
      select: { version: true },
    });
    if (row === null) throw new NotFoundException("Card not found");
    return { [`card:${cardId}`]: row.version };
  }

  private async load(
    boardId: string,
    cardId: string,
    options: { index?: boolean; indexColumnIds?: readonly string[] },
  ) {
    const loaded = await loadTargetedBoardAggregate(
      this.prisma as unknown as Prisma.TransactionClient,
      boardId,
      {
        cardIds: [cardId],
        ...(options.indexColumnIds !== undefined
          ? { indexColumnIds: options.indexColumnIds }
          : {}),
        ...(options.index === true ? { includeTargetColumn: true } : {}),
      },
    );
    if (loaded === null) throw new NotFoundException("Board not found");
    return loaded;
  }

  private async apply(
    boardId: string,
    actor: CardIntentActor,
    dto: ClaimCardIntentDto | MoveCardIntentDto | PatchCardIntentDto,
    action: BoardAction,
    versions: EntityVersions,
    intentFingerprint: string,
  ): Promise<CommandResponse> {
    const cardId = (action as BoardAction & { cardId: string }).cardId;
    const readVersion = versions[`card:${cardId}`];
    // Always pin the card version this intent read; a caller's map may add
    // other entities or override the card with an explicitly seen version.
    // An empty/partial map must not silently drop the read-card precondition.
    const preconditions = {
      ...(readVersion !== undefined ? { [`card:${cardId}`]: readVersion } : {}),
      ...(dto.ifMatchVersions ?? {}),
    };
    const command: CreateCommandDto = {
      commandId: dto.commandId ?? randomUUID(),
      action: action as unknown as Record<string, unknown>,
      ...(dto.ifMatch !== undefined ? { ifMatch: dto.ifMatch } : {}),
      ...(Object.keys(preconditions).length > 0
        ? { ifMatchVersions: preconditions }
        : {}),
    };
    return this.commands.apply(boardId, actor.actorId, command, {
      actorType: actor.actorType,
      actorRole: actor.actorRole,
      attribution: actor.attribution,
      ...(actor.principal !== undefined ? { principal: actor.principal } : {}),
      ...(actor.approvalId !== undefined
        ? { approvalId: actor.approvalId }
        : {}),
      targeted: true,
      intentFingerprint,
      ...(action.type === "MOVE_CARD"
        ? {
            planForApproval: (plan: ApprovalPlan): ApprovalPlan =>
              canonicalTargetedMovePlan(
                plan,
                (dto as MoveCardIntentDto).position,
              ),
          }
        : {}),
    });
  }
}

/**
 * Approval plan for a targeted move: keep the client's requested slot as the
 * authorized intent and let the server-resolved source/destination indexes
 * stay out of the hash. An unrelated card move between approval and retry
 * then cannot invalidate the human decision.
 */
function canonicalTargetedMovePlan(
  plan: ApprovalPlan,
  position: number | undefined,
): ApprovalPlan {
  return {
    ...plan,
    ...(plan.commands !== undefined
      ? {
          commands: plan.commands.map((command) =>
            command.action.type === "MOVE_CARD"
              ? {
                  ...command,
                  action: {
                    ...command.action,
                    targetedMove: true,
                    targetedPosition: position ?? null,
                  },
                }
              : command,
          ),
        }
      : {}),
  };
}

/** An archived card is in the cards map but in no column. */
function aggregateArchived(
  board: { cards: Record<string, unknown> },
  cardId: string,
): boolean {
  const card = board.cards[cardId] as { archivedAt?: number } | undefined;
  return card?.archivedAt !== undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Canonical JSON value for the intent fingerprint (sorted object keys). */
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          canonicalJson((value as Record<string, unknown>)[key]),
        ]),
    );
  }
  return value;
}
