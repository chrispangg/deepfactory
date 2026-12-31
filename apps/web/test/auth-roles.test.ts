import { expect, test } from "bun:test";
import { authCapabilities } from "../src/lib/auth-roles";

test("auth-off and sample mode get full access", () => {
  for (const auth of [
    null,
    { authenticated: false, user: null, role: null, authEnabled: false },
  ]) {
    expect(authCapabilities(auth)).toMatchObject({
      canWrite: true,
      canMessage: true,
      canManageFactory: true,
      canManageTasks: true,
      canManageRuns: true,
      canManageLibrary: true,
      canApproveGate: true,
      canAnswerQuestion: true,
      canCreateFactory: true,
    });
  }
});

test("global roles keep their existing UI access", () => {
  expect(
    authCapabilities({ authenticated: true, user: "ada", role: "admin", authEnabled: true }),
  ).toMatchObject({ canWrite: true, canCreateFactory: true, canApproveGate: true });
  expect(
    authCapabilities({ authenticated: true, user: "omar", role: "operator", authEnabled: true }),
  ).toMatchObject({ canWrite: true, canCreateFactory: true, canApproveGate: true });
  expect(
    authCapabilities({ authenticated: true, user: "vera", role: "viewer", authEnabled: true }),
  ).toMatchObject({
    canWrite: false,
    canMessage: false,
    canManageFactory: false,
    canApproveGate: false,
    canCreateFactory: false,
  });
});

test("factory-scoped roles follow the server capability matrix", () => {
  const scoped = (role: "owner" | "manager" | "approver" | "viewer") =>
    authCapabilities({
      authenticated: true,
      user: "scoped",
      role,
      authEnabled: true,
      factories: ["ws-1"],
    });

  expect(scoped("owner")).toMatchObject({
    isScoped: true,
    canMessage: true,
    canManageFactory: true,
    canManageTasks: true,
    canManageRuns: true,
    canManageLibrary: true,
    canApproveGate: true,
    canAnswerQuestion: true,
    canCreateFactory: false,
  });
  expect(scoped("manager")).toMatchObject({
    isScoped: true,
    canMessage: true,
    canManageFactory: false,
    canManageTasks: true,
    canManageRuns: true,
    canManageLibrary: true,
    canApproveGate: false,
    canAnswerQuestion: true,
    canCreateFactory: false,
  });
  expect(scoped("approver")).toMatchObject({
    isScoped: true,
    canWrite: false,
    canMessage: false,
    canManageFactory: false,
    canApproveGate: true,
    canAnswerQuestion: false,
    canCreateFactory: false,
  });
  expect(scoped("viewer")).toMatchObject({
    isScoped: true,
    canWrite: false,
    canMessage: false,
    canManageFactory: false,
    canApproveGate: false,
    canCreateFactory: false,
  });
});
