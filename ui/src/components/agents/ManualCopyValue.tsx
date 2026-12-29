import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";

export function ManualCopyValue({ value }: { value: string }) {
  const { t } = useI18n();
  return (
    <div className="mt-2 space-y-1.5">
      <p role="status" className="text-ui-meta text-muted-foreground">
        {t("agents.copyUnavailable")}
      </p>
      <Input
        aria-label={t("agents.copyManually")}
        className="font-mono text-ui-meta"
        value={value}
        readOnly
        onFocus={(event) => event.currentTarget.select()}
      />
    </div>
  );
}
