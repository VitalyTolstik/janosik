import { cardReferenceTitle } from "@/utils/card-nav";
import { splitHighlight } from "@/utils/filter";

interface CardReferenceProps {
  title: string;
  issueKey?: string;
  query?: string;
}

export function CardReference({ title, issueKey, query }: CardReferenceProps) {
  const displayTitle = cardReferenceTitle(title, issueKey);

  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-1.5" title={title}>
      {issueKey ? (
        <span className="shrink-0 text-ui-meta font-semibold tabular-nums text-muted-foreground">
          <CardReferenceText value={issueKey} query={query} />
        </span>
      ) : null}
      {displayTitle ? (
        <span className="min-w-0 truncate">
          <CardReferenceText value={displayTitle} query={query} />
        </span>
      ) : null}
    </span>
  );
}

function CardReferenceText({
  value,
  query,
}: {
  value: string;
  query?: string;
}) {
  if (!query?.trim()) return value;

  return splitHighlight(value, query).map((segment, index) =>
    typeof segment === "string" ? (
      <span key={index}>{segment}</span>
    ) : (
      <mark key={index} className="rounded-sm bg-primary/20">
        {segment.text}
      </mark>
    ),
  );
}
