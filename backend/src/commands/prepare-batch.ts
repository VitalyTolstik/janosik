import { BadRequestException } from "@nestjs/common";
import { markGuaranteedRollback } from "@/common/rollback-certainty";
import {
  actionFingerprint,
  prepareCommandDto,
  type PreparedCommand,
} from "./command-validation";
import type { CreateCommandDto } from "./dto/create-command.dto";

const MAX_IF_MATCH_VERSIONS = 100;

interface PreparationOptions {
  allowOversize?: boolean;
  approvalId?: string;
  allowMissingAt?: boolean;
  /** Only the server-generated inverse of a reviewed run may restore its stored holder. */
  exemptClaimGuard?: boolean;
}

/** Validate every entry before taking any lock or requesting approval. */
export function prepareBatch(
  boardId: string,
  actorId: string,
  dtos: readonly CreateCommandDto[],
  options: PreparationOptions,
): PreparedCommand[] {
  try {
    const ids = new Set(dtos.map(({ commandId }) => commandId));
    if (ids.size !== dtos.length) {
      throw new BadRequestException({
        message: "duplicate commandId in one batch",
        field: "commandIds",
        code: "idempotency_conflict",
      });
    }
    return dtos.map((dto) => {
      if (
        dto.ifMatchVersions !== undefined &&
        Object.keys(dto.ifMatchVersions).length > MAX_IF_MATCH_VERSIONS
      ) {
        throw new BadRequestException({
          message: `Too many ifMatchVersions keys (max ${MAX_IF_MATCH_VERSIONS})`,
          field: "ifMatchVersions",
        });
      }
      const entry = prepareCommandDto(dto, {
        boardId,
        allowOversize: options.allowOversize === true,
        allowMissingAt:
          options.approvalId !== undefined || options.allowMissingAt === true,
      });
      // External claims always bind to the authenticated actor. A guarded
      // inverse restores the previous holder even when a different admin reverts it.
      if (
        options.exemptClaimGuard !== true &&
        entry.action.type === "CLAIM_CARD" &&
        entry.action.claimedBy !== null
      ) {
        const action = { ...entry.action, claimedBy: actorId };
        return {
          ...entry,
          action,
          fingerprint: actionFingerprint(action, boardId),
        };
      }
      return entry;
    });
  } catch (error) {
    markGuaranteedRollback(error);
    throw error;
  }
}
