import { noteEntity, noteFacts } from "@/common/journal-entities";
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { BoardInvitationDto } from "@janosik/shared";
import {
  type RequestAttribution,
  HUMAN_ATTRIBUTION,
} from "@/auth/request-attribution";
import { PrismaService } from "@/common/prisma/prisma.service";
import { BoardWriteService } from "@/common/board-write.service";
import { PolicyGate } from "@/common/write-policy";
import { RealtimeService } from "@/realtime/realtime.service";
import { cancelInvitationMail } from "./invitation-mail";

/**
 * Opt-in invitations (TASK-35 addendum).
 *
 * A board invitation is a `BoardMember` row with `acceptedAt: null`: it is
 * invisible to every board route (the guard rejects it like a non-member)
 * and only shows up in the invitee's `GET /invitations` feed. Accepting
 * stamps `acceptedAt` — from then on the row is ordinary membership;
 * declining deletes the row. Both write an `Activity` event so the board
 * feed keeps the story complete.
 *
 * B-1: invitations are addressed to a *mailbox*. Until the account has
 * proven it owns that mailbox (`emailVerifiedAt`), the feed is empty and an
 * accept is refused — a squatter who registered someone else's address must
 * not see (or take) the boards that person is invited to.
 */
@Injectable()
export class InvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly boardWrite: BoardWriteService,
    private readonly realtime: RealtimeService,
    @Optional() private readonly policy?: PolicyGate,
  ) {}

  /** Pending, non-expired-board invitations of the caller, newest first. */
  async listForUser(userId: string): Promise<BoardInvitationDto[]> {
    if (!(await this.isVerified(userId))) return [];
    const invitations = await this.prisma.boardMember.findMany({
      where: {
        userId,
        acceptedAt: null,
        board: { deletedAt: null },
        // TASK-153: a lapsed invitation is not actionable and must not sit
        // in the feed until the sweep gets to it.
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      include: {
        board: { select: { title: true } },
        invitedBy: { select: { displayName: true, email: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    return invitations.map((invitation) => ({
      id: invitation.id,
      boardId: invitation.boardId,
      boardTitle: invitation.board.title,
      role: invitation.role,
      expiresAt: invitation.expiresAt?.getTime() ?? null,
      createdAt: invitation.createdAt.getTime(),
      invitedByName: invitation.invitedBy?.displayName ?? null,
      invitedByEmail: invitation.invitedBy?.email ?? null,
    }));
  }

  /** Accept a pending invitation — the board appears in `GET /boards`. */
  async accept(
    userId: string,
    invitationId: string,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
  ): Promise<void> {
    if (!(await this.isVerified(userId))) {
      throw new ForbiddenException(
        "Confirm your email address before accepting invitations",
      );
    }
    const invitation = await this.findPending(userId, invitationId);
    const accepted = await this.boardWrite.run(
      invitation.boardId,
      async (tx) => {
        const current = await tx.boardMember.findFirst({
          where: {
            id: invitation.id,
            boardId: invitation.boardId,
            userId,
            user: { disabledAt: null, emailVerifiedAt: { not: null } },
            acceptedAt: null,
            board: { deletedAt: null },
          },
        });
        if (!current) throw new NotFoundException("Invitation not found");
        if (
          current.expiresAt !== null &&
          current.expiresAt.getTime() <= Date.now()
        ) {
          await tx.boardMember.delete({ where: { id: current.id } });
          // A queued invitation letter must not arrive after the invitation
          // stopped being actionable.
          await cancelInvitationMail(tx, userId, invitation.boardId);
          return false;
        }
        await tx.boardMember.update({
          where: { id: invitation.id },
          data: { acceptedAt: new Date() },
        });
        await cancelInvitationMail(tx, userId, invitation.boardId);
        await tx.activity.create({
          data: {
            boardId: invitation.boardId,
            type: "member_invite_accepted",
            actorId: userId,
            actorType: attribution.actorType,
            apiTokenId: attribution.apiTokenId,
            agentSessionId: attribution.agentSessionId,
            agentName: attribution.agentName,
            details: { userId, role: current.role },
          },
        });
        await this.policy?.direct(tx, {
          operation: "invitation.accept",
          actorId: userId,
          boardId: current.boardId,
          invitationId: current.id,
        });
        return true;
      },
      undefined,
      { lockUserId: userId },
    );
    noteFacts({ phase: accepted ? "accepted" : "expired" });
    if (!accepted) throw new ConflictException("Invitation has expired");
    // The board's open member lists refresh right away: the invitee is a
    // member from this moment (TASK-36).
    this.realtime.publish(invitation.boardId, {
      type: "membership",
      boardId: invitation.boardId,
      userId,
      change: "accepted",
    });
    // INBOX-09: other tabs of the same recipient drop the card and refresh
    // the board switcher without waiting for the 30 s poll.
    this.realtime.publishUser(userId, {
      type: "invitation.resolved",
      id: invitation.id,
      resolution: "accepted",
    });
  }

  /** Decline a pending invitation — the row is dropped, access never granted. */
  async decline(
    userId: string,
    invitationId: string,
    attribution: RequestAttribution = HUMAN_ATTRIBUTION,
  ): Promise<void> {
    const invitation = await this.findPending(userId, invitationId);
    await this.boardWrite.run(
      invitation.boardId,
      async (tx) => {
        const current = await tx.boardMember.findFirst({
          where: {
            id: invitation.id,
            boardId: invitation.boardId,
            userId,
            user: { disabledAt: null },
            acceptedAt: null,
            board: { deletedAt: null },
          },
        });
        if (!current) throw new NotFoundException("Invitation not found");
        await tx.boardMember.delete({ where: { id: invitation.id } });
        await cancelInvitationMail(tx, userId, invitation.boardId);
        await tx.activity.create({
          data: {
            boardId: invitation.boardId,
            type: "member_invite_declined",
            actorId: userId,
            actorType: attribution.actorType,
            apiTokenId: attribution.apiTokenId,
            agentSessionId: attribution.agentSessionId,
            agentName: attribution.agentName,
            details: { userId, role: current.role },
          },
        });
        await this.policy?.direct(tx, {
          operation: "invitation.decline",
          actorId: userId,
          boardId: current.boardId,
          invitationId: current.id,
        });
      },
      undefined,
      { lockUserId: userId },
    );
    noteFacts({ phase: "declined" });
    this.realtime.publishUser(userId, {
      type: "invitation.resolved",
      id: invitation.id,
      resolution: "declined",
    });
  }

  private async isVerified(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { emailVerifiedAt: true },
    });
    return user?.emailVerifiedAt != null;
  }

  private async findPending(userId: string, invitationId: string) {
    const invitation = await this.prisma.boardMember.findFirst({
      where: {
        id: invitationId,
        userId,
        acceptedAt: null,
        board: { deletedAt: null },
      },
    });
    if (!invitation) {
      // Someone else's or unknown invitation — 404 either way, no probing.
      throw new NotFoundException("Invitation not found");
    }
    noteEntity("invitation", invitation.id, "target", invitation.boardId);
    noteEntity("member", invitation.id, "target", invitation.boardId);
    noteEntity("board", invitation.boardId, "scope", invitation.boardId);
    noteFacts({
      role: invitation.role?.toLowerCase() as "member" | "admin" | "viewer",
      expires: invitation.expiresAt !== null,
    });
    return invitation;
  }
}
