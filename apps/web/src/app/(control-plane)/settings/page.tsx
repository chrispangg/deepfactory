"use client";

import { useControlPlane } from "@/app/provider";
import { AccountView } from "@/features/auth/components/account-view";

export default function AccountPage() {
  const {
    isSampleMode,
    authState,
    loggingOut,
    handleLogout,
    factoryData,
    stateStoreName,
    sseConnected,
    setBanner,
  } = useControlPlane();

  return (
    <AccountView
      isSampleMode={isSampleMode}
      authState={authState}
      loggingOut={loggingOut}
      handleLogout={handleLogout}
      factoryData={factoryData}
      stateStoreName={stateStoreName}
      sseConnected={sseConnected}
      onNotice={(message) => setBanner(message)}
    />
  );
}
