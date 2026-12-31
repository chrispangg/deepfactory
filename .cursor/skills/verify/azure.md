# Azure profile and runtime.yaml

- `packages/adapter-azure` (`AcaDynamicSessionsSandboxProvider`, `AzureKeyVaultSecretProvider`, `AzureBlobArtifactStore`, `TeamsGateNotifier`, `ManagedIdentityTokenProvider`) passes all protocol conformance suites: `packages/adapter-azure/test/azure.test.ts`.
- The `runtime.yaml` loader (`examples/runtime.local.yaml`, `examples/runtime.azure-aca.yaml`) and an unmodified `examples/sample-factory` end-to-end run on the Azure profile: `packages/core/test/runtime-azure.test.ts`.
- `deepfactory runners build --dry-run`: `apps/cli/test/cli.test.ts`.
- The deployment template is `deploy/azure-aca/main.bicep`. Check it with `bicep build deploy/azure-aca/main.bicep --stdout`: `sessionSecret` has to be a `securestring` without a default value (the old `apiKeys` param is removed).
