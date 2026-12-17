import type { SettingsPageProps } from "@janosik/ui";
import { AdminPageHeader, NumberStepper } from "@janosik/ui/admin";
import { useState } from "react";

export default function ProbeSettings({ role, locale }: SettingsPageProps) {
  const [value, setValue] = useState("2");
  return (
    <>
      <AdminPageHeader title={`Probe ${role} ${locale}`} />
      <NumberStepper
        value={value}
        onChange={setValue}
        ariaLabel="Probe limit"
        increaseLabel="Increase probe limit"
        decreaseLabel="Decrease probe limit"
      />
    </>
  );
}
