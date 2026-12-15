import type { SettingsPageProps } from "@janosik/ui";
import { AdminPageHeader } from "@janosik/ui/admin";

export default function ProbeSettings({ role, locale }: SettingsPageProps) {
  return <AdminPageHeader title={`Probe ${role} ${locale}`} />;
}
