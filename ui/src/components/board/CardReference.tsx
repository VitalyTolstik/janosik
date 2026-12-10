import { cn } from "@/lib/utils";
import { cardReferenceTitle } from "@/utils/card-nav";
import { splitHighlight } from "@/utils/filter";

interface CardReferenceProps {
  title: string;
  issueKey?: string;
  query?: string;
  className?: string;
  keyClassName?: string;
  titleClassName?: string;
}

export function CardReference({
  title,
  issueKey,
  query,
  className,
  keyClassName,
  titleClassName,
}: CardReferenceProps) {
  const displayTitle = cardReferenceTitle(title, issueKey);

  return (
    <span
      className={cn("flex min-w-0 flex-1 items-baseline gap-1.5", className)}
      title={[issueKey, displayTitle].filter(Boolean).join(" · ")}
    >
      {issueKey ? (
        <span
          className={cn(
            "shrink-0 text-ui-meta font-semibold tabular-nums text-muted-foreground",
            keyClassName,
          )}
        >
          <CardReferenceText value={issueKey} query={query} />
        </span>
      ) : null}
      {displayTitle ? (
        <span
          data-testid="card-reference-title"
          className={cn("min-w-0 truncate", titleClassName)}
        >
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
