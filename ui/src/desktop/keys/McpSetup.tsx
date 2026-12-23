import { ChevronDown, Copy, Unplug } from "lucide-react";
import { useId, useState } from "react";

import { useToast } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { useI18n } from "@/i18n";
import { copyText } from "@/utils/clipboard";
import { clients, template, variable, type McpProfile } from "./mcp-template";

interface PickerProps {
  profile: McpProfile;
  onChange: (profile: McpProfile) => void;
}

function Picker({
  profile,
  onChange,
  prefix,
}: PickerProps & { prefix: string }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
      <div className="space-y-1.5">
        <label className="text-ui-label font-medium" htmlFor={id + "-client"}>
          {t("desktop.mcp.client")}
        </label>
        <SelectField<McpProfile["client"]>
          id={id + "-client"}
          testId={prefix + "-client"}
          value={profile.client}
          options={clients}
          onChange={(client) => onChange({ ...profile, client })}
        />
      </div>
      <div className="space-y-1.5">
        <label className="text-ui-label font-medium" htmlFor={id + "-instance"}>
          {t("desktop.mcp.instance")}
        </label>
        <SelectField<McpProfile["instance"]>
          id={id + "-instance"}
          testId={prefix + "-instance"}
          value={profile.instance}
          options={[
            { value: "first", label: t("desktop.mcp.first") },
            { value: "second", label: t("desktop.mcp.second") },
          ]}
          onChange={(instance) => onChange({ ...profile, instance })}
        />
      </div>
    </div>
  );
}

export function McpSetup({
  url,
  reconnect,
  profile,
  onChange,
}: PickerProps & { url: string; reconnect: boolean }) {
  const { t } = useI18n();
  const toast = useToast();
  const id = useId();
  const [expanded, setExpanded] = useState(reconnect);
  const { file, snippet } = template(profile, url);

  async function copy(address: boolean) {
    if (await copyText(address ? url : snippet)) {
      toast.success(
        t(address ? "desktop.keys.urlCopied" : "desktop.mcp.copied"),
      );
    } else {
      toast.error(
        t(address ? "desktop.keys.urlCopyError" : "desktop.mcp.error"),
      );
    }
  }

  return (
    <section
      className="@container/mcp rounded-lg border text-ui-label"
      aria-label={t("desktop.keys.endpoint")}
    >
      {reconnect && (
        <div
          role="status"
          className="flex items-start gap-3 bg-warning/10 p-4"
          data-testid="desktop-mcp-reconnect"
        >
          <Unplug className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <div className="space-y-1">
            <h2 className="font-semibold">{t("desktop.mcp.reconnect")}</h2>
            <p>{t("desktop.mcp.changed")}</p>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-muted/40 py-1 pl-3 pr-1">
        <span className="font-medium @max-[450px]/mcp:sr-only">
          {t("desktop.keys.endpoint")}
        </span>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <code className="select-all break-all font-mono">{url}</code>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="max-lg:size-11"
            aria-label={t("desktop.keys.copyUrl")}
            title={t("desktop.keys.copyUrl")}
            onClick={() => void copy(true)}
          >
            <Copy aria-hidden />
          </Button>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ml-auto max-lg:min-h-11 @max-[370px]/mcp:w-full @max-[370px]/mcp:justify-between"
          data-testid="desktop-mcp-toggle"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
        >
          {t("desktop.mcp.setup")}
          <ChevronDown
            className={expanded ? "rotate-180" : undefined}
            aria-hidden
          />
        </Button>
      </div>
      <div id={id} hidden={!expanded}>
        {expanded && (
          <div className="space-y-4 border-t p-4">
            <Picker
              prefix="desktop-mcp"
              profile={profile}
              onChange={onChange}
            />
            <p>{t("desktop.mcp.instruction", { file })}</p>
            <div className="overflow-hidden rounded-md border bg-muted/40">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b py-1 pl-3 pr-1">
                <code className="font-mono text-ui-meta">{file}</code>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="desktop-mcp-copy-template"
                  className="max-lg:min-h-11"
                  onClick={() => void copy(false)}
                >
                  <Copy aria-hidden />
                  {t("desktop.mcp.copy")}
                </Button>
              </div>
              <pre
                className="select-all whitespace-pre-wrap break-all p-3 font-mono text-ui-meta"
                data-testid="desktop-mcp-template"
              >
                <code>{snippet}</code>
              </pre>
            </div>
            <ol className="list-decimal space-y-1.5 pl-5 text-muted-foreground">
              <li className="wrap-anywhere">
                {t("desktop.mcp.environment", { variable: variable(profile) })}
              </li>
              <li>{t("desktop.mcp.verify")}</li>
            </ol>
            <p className="text-ui-meta text-muted-foreground">
              {t("desktop.mcp.local")}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}

// Copy a populated environment assignment only from the one-time reveal.
// Never insert the key into a project file, a launch command or the template.
export function McpSecret({
  profile,
  onChange,
  secret,
}: PickerProps & { secret: string }) {
  const { t } = useI18n();
  const toast = useToast();
  const id = useId();
  const name = variable(profile);
  async function copy() {
    if (await copyText(name + "=" + secret))
      toast.success(t("desktop.mcp.secretCopied"));
    else toast.error(t("account.tokens.copyFailed"));
  }
  return (
    <div className="space-y-3 rounded-md border p-3 text-ui-label">
      <Picker
        prefix="desktop-mcp-reveal"
        profile={profile}
        onChange={onChange}
      />
      <code className="block select-all break-all font-mono text-ui-meta">
        {name}
      </code>
      <p className="text-muted-foreground" id={id}>
        {t("desktop.mcp.sensitive")}
      </p>
      <Button
        type="button"
        size="sm"
        className="max-lg:min-h-11"
        variant="outline"
        aria-describedby={id}
        data-testid="desktop-mcp-copy-secret"
        onClick={() => void copy()}
      >
        <Copy aria-hidden />
        {t("desktop.mcp.copySecret")}
      </Button>
    </div>
  );
}
