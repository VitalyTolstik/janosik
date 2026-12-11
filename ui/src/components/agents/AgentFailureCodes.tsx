import { SupportCode } from "@/components/errors/SupportDiagnostics";

export function AgentFailureCodes({
  codes,
  boards,
}: {
  codes?: Record<string, string>;
  boards: readonly { id: string; title: string }[];
}) {
  if (!codes) return null;
  const entries = Object.entries(codes);
  if (!entries.length) return null;
  return (
    <ul className="w-full min-w-0 space-y-2">
      {entries.map(([boardId, requestId]) => (
        <li key={boardId} className="min-w-0">
          <p className="break-words text-ui-meta text-muted-foreground">
            {boards.find((board) => board.id === boardId)?.title ?? boardId}
          </p>
          <SupportCode requestId={requestId} />
        </li>
      ))}
    </ul>
  );
}
