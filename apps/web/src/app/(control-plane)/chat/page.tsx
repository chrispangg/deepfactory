import { Suspense } from "react";
import { ChatPageClient } from "../_components/chat-route";

export default function ChatPage() {
  return (
    <Suspense fallback={<div className="h-full bg-background" />}>
      <ChatPageClient />
    </Suspense>
  );
}
