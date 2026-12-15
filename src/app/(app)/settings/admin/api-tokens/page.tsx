import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { Topbar } from "@/components/layout/topbar";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { ApiTokensManager } from "@/components/settings/ApiTokensManager";

export default async function ApiTokensPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  if (!hasPermission(session, "users:manage")) redirect("/dashboard");
  return (
    <>
      <Topbar title="API tokens" subtitle="Credentials for Hermes and other agents" breadcrumbs={[{ label: "Settings", href: "/settings" }, { label: "API tokens" }]} />
      <main className="flex-1 overflow-auto p-6 max-w-4xl">
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-semibold">Hermes tokens</CardTitle>
          </CardHeader>
          <CardContent>
            <ApiTokensManager />
          </CardContent>
        </Card>
      </main>
    </>
  );
}
