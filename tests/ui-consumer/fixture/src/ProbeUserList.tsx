import type { UserListPageProps } from "@janosik/ui";
import { Link, useLocation } from "react-router-dom";

export default function ProbeUserList({ role, locale }: UserListPageProps) {
  const { pathname, search } = useLocation();
  const detail = new URLSearchParams({
    tab: "x-user",
    returnTo: pathname + search,
  });
  return (
    <Link data-testid="probe-user-list" to={`/admin/users/u-1?${detail}`}>
      {role}|{locale}
    </Link>
  );
}
