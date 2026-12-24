"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import type { SerializedConnectedCompany } from "@/lib/accounting/connected-companies";
import { ConnectedCompanyDialog } from "../connected-company-dialog";

export function EditCompanyButton({
  company,
  contacts,
}: {
  company: SerializedConnectedCompany;
  contacts: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Edit
      </Button>
      {open && (
        <ConnectedCompanyDialog
          company={company}
          contacts={contacts}
          onClose={() => setOpen(false)}
          onDeleted={() => router.replace("/company/connected")}
        />
      )}
    </>
  );
}
