import type { UserPageProps } from "@janosik/ui";
import { AdminPanel } from "@janosik/ui/admin";

export default function ProbeUser({ role, locale, userId }: UserPageProps) {
  return (
    <AdminPanel data-testid="probe-user">
      {[userId, role, locale].join("|")}
    </AdminPanel>
  );
}
