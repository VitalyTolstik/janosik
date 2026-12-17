/** Announce a refused action in place while keeping its draft open. */
export function QuotaRefusalMessage({
  message,
  id,
}: {
  message: string;
  id?: string;
}) {
  return (
    <p id={id} role="alert" className="text-ui-body text-destructive">
      {message}
    </p>
  );
}
