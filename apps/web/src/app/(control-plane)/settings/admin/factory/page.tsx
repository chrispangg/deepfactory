import { Suspense } from "react";
import { ServerFactoryRoute } from "../../../_components/server-factory-route";

export default function ServerFactoryPage() {
  return (
    <Suspense>
      <ServerFactoryRoute />
    </Suspense>
  );
}
