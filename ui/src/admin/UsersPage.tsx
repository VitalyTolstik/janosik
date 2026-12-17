import { AdminPageGuard } from "./AdminPageGuard";
import { EntityPage } from "./EntityPage";
import { useEntityConfig } from "./entity-configs";
import { useAdminPages } from "./use-admin-pages";

export default function UsersPage() {
  const config = useEntityConfig("users");
  const { userList } = useAdminPages();
  if (userList) {
    return (
      <AdminPageGuard key={userList.guardKey}>
        <userList.Page {...userList.props} />
      </AdminPageGuard>
    );
  }
  return <EntityPage config={config} />;
}
