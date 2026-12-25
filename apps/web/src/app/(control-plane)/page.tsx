import { Suspense } from "react";
import { HomePageClient } from "./_components/home-route";

export default function HomePage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <HomePageClient />
    </Suspense>
  );
}
