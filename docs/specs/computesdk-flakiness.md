# ComputeSDK Sandbox Flakiness Investigation

Status: **Investigation complete — recommendations for implementation. No application source or test
files changed.**
Baseline: `chrispangg/deepfactory` at `709e37c` (branch `investigation/computesdk-flakiness`).
Scope: ComputeSDK sandbox provider, Cloud Agent Run engine, workspace hydration/snapshot, runtime
config, and installed `computesdk@4.2.5` / `daemond@0.1.12` / Pi `1.11.0` sources.

Confidence labels used below:

- **Verified** — read directly in this tree or observed in a local reproduction.
- **Likely** — strong mechanism supported by verified code paths; the exact remote provider/network
  event for the specific failed runs cannot be proven from the repository alone.
- **Hypothesis** — plausible but needs logs/metadata from the hosted deployment to confirm.

---

## 1. Executive summary

| Failure class | Where it originates | Root-cause assessment | Highest-leverage mitigation |
| --- | --- | --- | --- |
| 1. `fork/exec /bin/sh: no such file or directory` during clone | ComputeSDK in-sandbox runtime spawning `/bin/sh`; surfaced by `hydrateWorkspaceRepo` | **Verified mechanism, Likely cause:** the router placed the run on a sandbox whose shell/rootfs was missing or not ready; DeepFactory ignored the earlier `mkdir` exit code and had no readiness preflight. | Add allocate preflight (shell, workspace clean, writable runtime dir) + retry/unfit-sandbox error; expose actual provider metadata. |
| 2. `fatal: destination path '.' already exists and is not an empty directory.` during clone | `hydrateWorkspaceRepo` in-place clone retry | **Verified and reproduced:** the main-branch fallback (and mirror/moved-repo retries) runs `git clone ... .` again in the same directory after a failed attempt, without cleanup. Any first clone failure that left files produces this secondary error and hides the real cause. A genuinely non-empty `/workspace` is also possible but less likely. | Clean partial clone state (or require a clean workspace) before any retry and preserve the original error. |
| 3. `Agent 'pi' failed: Connection error.: AggregateError (ECONNREFUSED)` | Pi `pi-ai` transport error → `PiHarnessAdapter` summary → engine `HARNESS_REPORTED_FAILURE` | **Verified error chain:** Pi's connection error is retryable and retries 3 times over ~14s. **Likely cause:** the model gateway `server.publicUrl` (or provider egress, when direct) was temporarily refusing connections; `ModelConnector` caches its connectivity test per `targetRef`/harness and skips testing subsequent ComputeSDK sandboxes. | Re-test model connectivity per sandbox (or include sandbox identity in cache key), classify no-activity connection errors as transient, and retry the pre-agent phase on a fresh sandbox. |
| 4. `Cannot write /run/factory/pi/system-prompt.md: daemond: write ... permission denied` | `PiHarnessAdapter` hardcoded runtime dir → `putFiles` → ComputeSDK files API → in-sandbox runtime/daemon EACCES | **Verified path and permission issue:** `/run/factory/pi` is created under `/run`, which is root-owned `0755` on a standard sandbox. A non-root provider placement cannot create it. The router can place ComputeSDK sandboxes on providers with different users/images, so this is intermittent. `Computesdk` docs' "running as root" observation is not a router guarantee. | Make the runtime dir writable (e.g. `/tmp/deepfactory/<harness>` with restrictive perms) and/or make the provider ensure writability during preflight; pin provider order if needed. |
| 5. Long-run timeouts / `seed daemon: command timed out` / `sandbox didn't return patch` | ComputeSDK platform/runtime defaults + DeepFactory provider timeouts | **Prior fixes verified:** commit `7056c78` added a 1-hour streaming timeout and streamed `getFiles`. **Remaining risks:** `getFiles`, binary `putFiles`, `setupCommands` and `mkdir` still send no explicit timeout (falling back to the platform/daemon default), the 1-hour exec cap is shorter than the 2-hour run limit and the 60-minute default `lifetimeMinutes`, and SDK tracked-process fallback can shorten a >790s timeout to 790s. | Pass explicit/remaining-time timeouts to all provider operations; align `DEFAULT_EXEC_TIMEOUT_MS`, `limits.hours`, and `lifetimeMinutes`. |

**Bottom line:** the failures are mostly sandbox-allocation/placement and pre-agent lifecycle
problems, not agent-logic bugs. The highest-value work is a small, well-classified **pre-agent
retry boundary** (allocate → preflight → hydrate → stage → model connect) that always destroys and
replaces an unhealthy sandbox, plus two deterministic fixes: safe clone retry cleanup and a writable
runtime directory. Deployment-side `providerOrder`, `runtimeDir`, and `lifetimeMinutes` changes can
reduce symptoms immediately, but without provider metadata and lifecycle retries the router can
always pick a bad placement again.

---

## 2. Verified execution paths

### 2.1 DeepFactory → ComputeSDK provider

`packages/adapter-sandbox-computesdk/src/computesdk-provider.ts`:

- `buildClient` (`L107-122`) creates `platform({ apiKey, baseUrl, fetch })` from `computesdk@4.2.5`
  and wraps it in `createCompute({ defaultProvider: provider })`.
- `allocate` (`L189-246`) sends `name`, `envs`, `template`, `modules`, `size`, `providerOrder`, and
  `timeout` (`lifetimeMinutes * 60_000`) to `instances.create`. It then runs
  `mkdir -p <workspaceDir>` (`L219`) **without checking the result**, followed by runner
  `setupCommands` (`L220-227`) with no timeout.
- `putFiles` (`L248-275`) writes text via `instance.filesystem.writeFile` (`L255-256`); binary files
  are base64-decoded with shell commands (`L259-273`) with no timeout.
- `getFiles` (`L277-328`) runs a shell script through `runCommand` with streaming `onStdout`
  (`L297-301`), but **no timeout**.
- `execStream` (`L330-400`) joins argv with `shQuote` into a command string (`L338`) and calls
  `runCommand` with streaming callbacks and `timeout` defaulting to `DEFAULT_EXEC_TIMEOUT_MS`
  = 1 hour (`L105`, `L349-355`). Cancellation breaks the local iterator; it is not passed as a
  cancellation to the remote platform command.
- `resolveRunner` (`L160-187`) only propagates `template`, `modules`, `size` from `x-computesdk`
  hints; `providerOrder` and `lifetimeMinutes` are provider-wide options only.

### 2.2 Installed ComputeSDK SDK behaviour

Installed version: `computesdk@4.2.5` at
`node_modules/.bun/computesdk@4.2.5/node_modules/computesdk/dist/index.mjs`.

- `platform` is a `defineProvider` adapter (`L4028`). Create sends `POST /api/v1/sandboxes`
  (`SANDBOXES = "/api/v1/sandboxes"`, `L3638`; `instances.create` `L4043-4102`). It waits up to
  `CREATE_DEADLINE_MS = 6 minutes` (`L3660`), retries network/timeout create errors with the same
  idempotency key, and returns as soon as the platform reports `detail.status === "running"`
  (`L4066-4068`). It does **not** probe that commands, files, or `/bin/sh` actually work.
- Create options accepted by the platform include `size`, `providerOrder`, `timeout`, `name`
  (sent as `label`), `envs`, `template`, `modules`, etc. (`KNOWN_CREATE_KEYS`, `L3738+`;
  `buildCreateBody`, `L3810+`).
- `GeneratedInstance` uses the platform provider's native methods: `streamCommand` for
  `runCommand` calls with `onStdout/onStderr` (`L2050-2057`), otherwise `methods.runCommand`
  (`L2135`). The JS `daemond` path (`L2058+`) is not used by the `platform` provider because it has
  native `streamCommand`/`runCommand` and defaults to `processRuntime: "shell"`
  (`splitProcessRuntime`, `L2742-2749`).
- Streaming commands use `POST /api/v1/sandboxes/:id/commands` with SSE events
  (`streamCommand`, `L4282-4317`). Non-stream commands use the same endpoint with a buffered
  response (`L4256-4280`). For a timeout over `BUFFERED_COMMAND_LIMIT_MS = 790_000 ms` (13m10s),
  `runLongCommand` first tries the tracked process API (`POST /processes`), and if the provider
  reports `process_runtime_unavailable`, falls back to buffered commands with a **790s** timeout
  and only logs a warning (`L3663-3673`, `L4267-4271`, `L4283-4287`).
- Filesystem text operations use the platform HTTP files API (`readFile`/`writeFile`/`mkdir`/
  `readdir`/`exists`/`remove`, `L4355-4425`). `writeFile` rejects payloads whose JSON body exceeds
  4 MB (`FILE_CONTENT_LIMIT_BYTES`, `L3676`) and calls `request(..., false)` (no network retry,
  `L4377-4385`). `request` only retries `sandbox_booting`, 429, and (when enabled) fetch network
  errors (`L3700-3727`).
- `toInfo` exposes sandbox metadata the SDK already knows but DeepFactory does not capture:
  `metadata.provider`, `providerSandboxId`, `platformStatus`, `region`, `placement`, `image`,
  `requestedImage` (`L3892-3913`).

### 2.3 In-sandbox ComputeSDK runtime and `daemond`

The investigation sandbox (also a ComputeSDK `/workspace` sandbox) contained
`/root/.local/share/computesdk/runtime/0.1.0-rc.6/computesdk-runtime`, a statically linked Go
binary. Its embedded strings include `/bin/sh`, `fork/exec`, `seed daemon: command timed out`,
`daemond:` error prefixes, `/v1/files`, `/v1/fs/remove`, `/v1/pty`, `/v1/boxes`, and daemon
protocol strings. The `daemond@0.1.12` JS package (`dist/seed-script.js`, `dist/runtime/seed-launcher.js`)
is the launcher/daemon implementation for providers without native process support; the platform's
Go runtime contains its own compatible seed-daemon implementation.

**Consequence:** errors prefixed `daemond:` or `seed daemon:` (and Go-style
`fork/exec /bin/sh: no such file or directory`) originate inside the ComputeSDK platform/runtime
side, not in DeepFactory or the JS `computesdk`/`daemond` client code. We could verify the exact
message formats and timeout defaults from the installed sources/binary strings, but the hosted
platform server's provider-placement decisions are remote and not in this repo.

### 2.4 Cloud Agent Run pre-agent lifecycle

`packages/core/src/cloud-agent-runner.ts` `executeRun`:

1. `LimitedSandbox.allocate` (`L2035-2049`) → `provider.allocate` (create + `mkdir` +
   `setupCommands`). `LimitedSandbox` wraps time limits and release
   (`packages/core/src/limited-sandbox.ts`).
2. `modelConnector.connect` (`L2059-2074`) chooses whether the sandbox calls the model gateway
   through `server.publicUrl` or the agent calls the provider directly.
3. `hydrateWorkspaceRepo` (`L2083-2099`) clones the repository.
4. Snapshot restore (`L2119-2152`).
5. Harness staged files built and written with `putFiles` (`L2217-2232`).
6. Agent turn command runs via `execStream` (`L2394-2417`).
7. On failure the catch block sets `RUN_EXECUTION_ERROR` (`L2584-2614`); finally releases the
   sandbox (`L2615-2623`). There is **no automatic retry of the pre-agent lifecycle** on transient
   sandbox/network errors. The only in-turn retry is the existing "session lost" requeue at
   `L2426-2437`, which requires `exitCode !== 0`. Pi reports model failure with exit code `0`
   (`L2440-2441`, `L2514-2526`), so it bypasses that path.

---

## 3. Root-cause analysis by failure class

### 3.1 `fork/exec /bin/sh: no such file or directory` during workspace clone

**Observed runs:** `run-4682de2e`, `run-3496fc03`.

**Verified chain:**

1. DeepFactory's `hydrateWorkspaceRepo` runs `git ... clone ... .` via `execInSandbox`
   (`packages/core/src/workspace-snapshot.ts:224-250`).
2. `execInSandbox` calls `sandbox.execStream` (`workspace-snapshot.ts:47-66`) and collects stderr.
3. `ComputeSdkSandboxProvider.execStream` joins argv into one shell string (`computesdk-provider.ts:338`)
   and calls `instance.runCommand(command, { onStdout, onStderr, timeout })`.
4. The ComputeSDK platform routes this to the in-sandbox runtime, which spawns `/bin/sh` to run the
   command string. If `/bin/sh` cannot be `fork/exec`'d, Go `os/exec` produces exactly
   `fork/exec /bin/sh: no such file or directory`.
5. `hydrateWorkspaceRepo` throws
   `Failed to clone repository '<url>': <stderr>` (`workspace-snapshot.ts:278-280`).

**Amplifier (Verified by reproduction):** `allocate` ignores the `mkdir -p /workspace` result
(`computesdk-provider.ts:219`). The default `factory/runners/linux-standard.yaml` has no
`setupCommands`, so a sandbox with a missing/broken shell is accepted, and the failure only appears
at the first important workspace command — the clone. I ran a temporary fake-instance script in
`/tmp` (not committed): an instance returning exit code 127 with
`fork/exec /bin/sh: no such file or directory` for `mkdir` still produced a valid `SandboxHandle`
from `allocate`.

**Why intermittent:**

- **Likely:** the ComputeSDK router chooses the provider/image for each create; DeepFactory sends
  `template: pi` but no `providerOrder` in `factory/runtime.yaml`. Some placements may have an image
  without a usable `/bin/sh`, or the platform reports `running` before the sandbox's rootfs/shell
  is actually ready (the SDK's create loop stops at platform status `running`, `L4066-4068`).
- DeepFactory does not record the actual provider/region/image of the created sandbox, so the
  failing placement cannot be identified from run data today.
- The successful no-repo diagnostic and the current investigation sandbox (Debian 12, root,
  `/bin/sh -> dash`) prove the template/placement normally has a shell; this is a placement/boot
  state issue rather than a DeepFactory command-format issue.

**Not the cause:** missing `git` would produce `git: not found`/exit 127, not a Go `fork/exec
/bin/sh` error. Missing shell is upstream of the command binary.

---

### 3.2 `fatal: destination path '.' already exists and is not an empty directory.`

**Observed run:** `run-f0e597f4`.

**Verified and reproduced (deterministic bug):**

In `hydrateWorkspaceRepo` (`packages/core/src/workspace-snapshot.ts`):

- `runCloneAttempt` always clones into `.` (`L224-240`).
- If `baseBranch === "main"` and no commit, a failed first attempt immediately runs a second
  `git clone` **in the same working directory** without cleaning it (`L242-249`).
- Mirror-assisted fallback (`L253-258`) and moved-repository retry (`L260-265`) have the same
  in-place retry behavior.
- Git leaves a partially initialized `.git`/working tree behind when a clone is interrupted after
  target creation (network drop, auth failure, branch mismatch, etc.). The second attempt then
  fails with exactly `fatal: destination path '.' already exists and is not an empty directory.`
  and the original failure is discarded.

I reproduced this with a fake sandbox script in `/tmp`: first clone returned a transient DNS
failure, second clone returned `destination path '.' already exists`, and `hydrateWorkspaceRepo`
threw:

```text
Failed to clone repository 'https://github.com/Chrispangg/deepfactory.git': fatal: destination path '.' already exists and is not an empty directory.
```

**Secondary possibility (Hypothesis):** `/workspace` could already contain files on some placement
(template image content or runner `setupCommands` writing into cwd). `allocate` only runs
`mkdir -p /workspace` and never asserts emptiness; the success diagnostic showed `/workspace` empty
on one placement, not all. Either way, the fix is to inspect the workspace before cloning and never
retry into a dirty directory.

**Why intermittent:** requires a first-attempt clone failure that leaves files behind; the displayed
error is the deterministic second attempt, not the underlying transient failure. Preserving the
first error is essential for classifying/retrying correctly.

---

### 3.3 Pi `Connection error.: AggregateError (ECONNREFUSED)`

**Observed runs:** `run-c7c3ea9d`, `run-a0e15c76`, `run-a846f46c`.

**Verified error chain:**

- Pi `1.11.0` (`@earendil-works/pi-coding-agent`) uses `@earendil-works/pi-ai`.
  `APIConnectionError` defaults its message to `"Connection error."`; `withCauseDetail`
  (`pi-ai/dist/utils/error-body.js`) appends the deepest cause message/code, producing
  `"Connection error.: AggregateError (ECONNREFUSED)"`.
- `isRetryableAssistantError` (`pi-ai/dist/utils/retry.js`) matches `connection.?error`,
  `connection.?refused`, `ECONNREFUSED`, etc. Pi's defaults (`settings-defaults.js`) are
  `maxRetries: 3`, `baseDelayMs: 2000`, `maxAgentDelayMs: 60000`: retries sleep ~2s, ~4s, ~8s
  (`retryDelayMs` = `baseDelayMs * 2^(attempt-1)`), so all three retries finish in roughly 14s if
  connections are refused instantly.
- `PiHarnessAdapter.parseOutputLine` emits a non-fatal `PI_RETRY` error for `auto_retry_start`
  (`packages/core/src/pi-harness.ts:174-180`) and a failed `run_completed` with
  `readProviderError(errorMessage)` for `agent_end` (`L181-187`, `L237-242`).
- `cloud-agent-runner.ts` holds events until `AGENT_ACTIVITY`
  (`assistant_text`/`tool_use`/`tool_result`/`usage`, `L347-353`, `L2379-2391`), then sees
  `agentFailed = exitCode !== 0 || agentResult?.status === "failed"` (`L2441`). Because Pi exits
  `0`, the run fails as `HARNESS_REPORTED_FAILURE` with
  `Agent 'pi' failed: Connection error.: AggregateError (ECONNREFUSED)` (`L2514-2526`). The
  session-lost requeue at `L2426-2437` only handles `exitCode !== 0`, so this never retries.
- The agent never produced `AGENT_ACTIVITY`, so the failure occurred before any model work/tool use.

**Where Pi was connecting:**

- When `server.publicUrl` is configured, `ModelGateway` advertises
  `${publicUrl}/model-gateway/<session>/<route>/` (`packages/core/src/model-gateway.ts:198-224`).
  `ModelConnector` returns endpoint URLs `${sessionUrl}${route.id}` (`packages/core/src/model-access.ts:84-89`).
  `PiHarnessAdapter.buildStagedFiles` writes `${runtimeDir}/agent/models.json` with those base URLs
  (`pi-harness.ts:99-106`). A live ComputeSDK sandbox in this investigation had `models.json` pointing
  at the hosted `/model-gateway/...` URL, confirming the hosted factory uses `server.publicUrl` for
  Pi model calls.
- For ComputeSDK, `handle.rootDir` and `handle.serverUrls` are unset (`computesdk-provider.ts:234-245`),
  so `cloud-agent-runner.ts` selects `modelSession.publicUrl` when present (`L2063-2065`); otherwise
  `ModelConnector` falls back to direct provider keys with the `MODEL_CALLED_BY_AGENT` warning
  (`model-access.ts:49-68`).

**Why intermittent (Likely/Hypothesis):**

1. **Public gateway/tunnel temporarily refuses connection (Likely).** If the Control Plane is
   restarting/redeploying (e.g. one observed failure coincided with `SERVER_STOPPED`), a tunnel or
   host port forwarding to it can refuse TCP connections; a remote sandbox sees `ECONNREFUSED` (or
   an edge/gateway timeout). All Pi retries happen in ~14s, shorter than a typical deploy/restart.
2. **ModelConnector preflight is effectively cached away (Verified code fact).** `connectToServer`
   only tests Pi against the gateway once per setup key
   `[req.targetRef, handle.rootDir === undefined, harness.type, routes]`
   (`model-access.ts:91-95`). For ComputeSDK, `targetRef = "computesdk:pi"` and `rootDir` is
   `undefined` for every run, so only the first successful run on a server performs the real
   "Say hello" reachability test (`model-access.ts:123-161`). Later runs skip it; if the gateway or
   tunnel is unavailable or a new placement cannot reach it, that is only discovered by Pi's own
   14s retry loop and becomes a failed run instead of falling back to direct keys with a warning.
3. **Provider-specific egress rejection (Hypothesis).** If no public URL is used (or if a direct
   provider endpoint is used), a ComputeSDK placement whose egress/firewall rejects outbound
   connections with RST could produce `ECONNREFUSED`. This is less typical than DNS/timeouts for a
   public model API, but placement differences would explain intermittency.
4. **ModelConfig/auth is present (Verified):** `PiHarnessAdapter.findModelRoutes` correctly finds
   the DeepSeek key and configures either the gateway or direct provider; the failure is transport,
   not "no API key".

**What we cannot verify without hosted logs:** the exact `publicUrl` routing/tunnel state and
provider placement at the time of each failed run. Adding the target host (redacted) and sandbox
provider metadata per run would distinguish (1)/(2)/(3).

---

### 3.4 `Cannot write /run/factory/pi/system-prompt.md: daemond: write ... permission denied`

**Observed runs:** `run-c003e4bd`, `run-a59319b2`.

**Verified path:**

1. `PiHarnessAdapter` defaults `runtimeDir` to `/run/factory/pi`
   (`packages/core/src/pi-harness.ts:49`) and stages `${runtimeDir}/system-prompt.md` first
   (`L84-86`). `runtimeDir` can be overridden through
   `harnesses.adapters.pi.runtimeDir` (`apps/cli/src/runtime.ts:134-157`; documented in
   `apps/web/content/docs/self-hosting/runtime-yaml.mdx:131-155`).
2. `executeRun` calls `sandboxProvider.putFiles(handle, stagedFiles)`
   (`cloud-agent-runner.ts:2217-2232`).
3. `ComputeSdkSandboxProvider.putFiles` writes text through `instance.filesystem.writeFile`
   (`computesdk-provider.ts:255-256`).
4. The ComputeSDK platform `filesystem.writeFile` sends `POST /api/v1/sandboxes/:id/files` with
   `{ path, content }` (`computesdk/dist/index.mjs:4377-4385`). The request is not retried.
5. The error string `daemond: write <path>: permission denied` comes from the ComputeSDK
   server/runtime filesystem/daemon layer (`Cannot write ...` is not present in DeepFactory, the JS
   `computesdk` package, or the JS `daemond` package); the underlying OS error is EACCES.

**Why intermittent:**

- `/run` is root-owned mode `0755` on a standard Linux image (verified in this investigation
  sandbox: `uid=0(root)`, `/run` `drwxr-xr-x root root`, `/run/factory` not writable by non-root).
  A sandbox running as a non-root user cannot `mkdir -p /run/factory/pi` or write there.
- The ComputeSDK router places sandboxes on providers with different images/users. The provider
  docs say a fresh plain sandbox was verified as `root` with `HOME=/root`, but that is one observed
  placement, not a guarantee across the router's providers. A retry landing on a root placement
  succeeds; a non-root placement fails at the first staged file (`system-prompt.md`).
- The control-plane restart/`SERVER_STOPPED` coincidence on one run is likely unrelated to the
  in-sandbox EACCES: `SERVER_STOPPED` is produced by DeepFactory's recovery path
  (`packages/core/src/interrupted-run.ts`) when the server stops; it does not change sandbox
  filesystem ownership. A deploy/restart could cause a new run/retry to land on a different
  ComputeSDK placement, which would explain the different outcome.

**Quick deployment-only mitigation:** set
`harnesses.adapters.pi.runtimeDir: /tmp/deepfactory/pi` in the hosted `runtime.yaml` (absolute,
outside `/workspace`, so `assertStagedOutsideWorkspace` in `cloud-agent-runner.ts:356-369` accepts
it). `/tmp` is mode `1777`. A code fix should create a private directory (`0700`) and ideally make
the path provider-aware.

---

### 3.5 Timeouts, daemon defaults, and long runs

**Verified improvements from `7056c78`:**

- `ComputeSdkSandboxProvider.execStream` now sends `timeout = 60 * 60 * 1000` when no
  `timeoutSec` is given (`computesdk-provider.ts:101-105`, `349-355`), avoiding the platform/daemon
  default that produced `seed daemon: command timed out` / exit 124 for agent commands.
- `getFiles` reads through `onStdout` streaming callbacks (`computesdk-provider.ts:293-312`) so
  large base64 patches are not truncated to the tail; a provider that truncates without streaming
  now fails clearly instead of returning a corrupt patch.
- The SDK's `platform` provider uses native SSE streaming (`streamCommand`) and only falls back to
  daemond when a non-platform provider lacks native streaming/process support; the old failure came
  from the platform/sandbox runtime's own default timeout, not from the JS `daemond` path.

**Remaining flakiness/timeout risks:**

1. **No explicit timeout on several calls.** `getFiles` (`computesdk-provider.ts:297-301`),
   binary `putFiles` shell commands (`L261-267`), `setupCommands` (`L220-227`), and `mkdir` (`L219`)
   pass no timeout. They inherit the ComputeSDK platform/runtime command default (the JS seed
   daemon defaults to 60s; `daemond/dist/runtime/seed-launcher.js` `timeoutMs` default 60_000 when
   absent), so large patch reads, large binary writes, or slow `setupCommands` (e.g. `npm install
   -g bun`) can still time out. For `setupCommands` a timeout only produces a warning and the run
   continues with missing tooling.
2. **Exec timeout shorter than the run limit.** `DEFAULT_EXEC_TIMEOUT_MS` is 1 hour, while
   `DEFAULT_RUN_LIMITS.hours` is 2 (`packages/core/src/run-limits.ts:4`; `factory/runtime.yaml`
   sets `limits.hours: 2`). An agent command allowed by the run limit can be killed by the provider
   timeout at 1 hour.
3. **Sandbox lifetime shorter than the run limit.** `factory/runtime.yaml:25` defaults
   `lifetimeMinutes: 60`, so the ComputeSDK router destroys the sandbox after 60 minutes while
   DeepFactory still allows a 2-hour run. This can cause mid-run sandbox/daemon failures on long
   runs independently of the exec timeout.
4. **SDK tracked-process fallback.** Because the 1-hour timeout is `> 790_000 ms`, the SDK tries
   `POST /processes`; if a provider/platform answers `process_runtime_unavailable`, it silently
   reduces the timeout to 790s (~13m) and only logs a warning (`computesdk/dist/index.mjs:3663-3673`,
   `4282-4287`). A long agent command can therefore still time out around 13 minutes on providers
   without tracked processes.
5. **Non-retried file writes.** `writeFile` calls `request(..., false)` so transient network errors
   during staging fail the run immediately (`computesdk/dist/index.mjs:4377-4385`); text files over
   the 4 MB files-API body limit are rejected outright (`L3676`, `4379-4381`).
6. **Abort does not kill remote process.** `execStream` returns exit 130 locally when its signal
   aborts (`computesdk-provider.ts:391-395`) without cancelling the platform command; the sandbox
   is later destroyed on release, so cancelled work can keep running briefly. Not observed as the
   main flake, but relevant to restarts/limits.

---

## 4. Prioritized mitigations (impact vs effort)

### Immediate deployment/config changes (no code)

| Rank | Change | Addresses | Effort | Notes / caveats |
| --- | --- | --- | --- | --- |
| 1 | Set `harnesses.adapters.pi.runtimeDir: /tmp/deepfactory/pi` (or ensure all ComputeSDK placements are root) in hosted `runtime.yaml` | #4 | Minutes | Already supported by `apps/cli/src/runtime.ts:134-157`; outside `/workspace` is allowed by `assertStagedOutsideWorkspace`. Prefer code to create `0700` dir; `/tmp` is shared within one-run sandbox. |
| 2 | Pin `sandbox.providerOrder` to known-good provider(s) and/or `size` after collecting placement metadata from live allocations | #1, #3, #4, #5 | Tens of minutes | Provider order names come from ComputeSDK; do a diagnostic sweep first (section 5). `providerOrder` is already wired in `computesdk-provider.ts:207-209` and `apps/cli/src/runtime.ts:570`. Do not guess provider names blindly. |
| 3 | Align `lifetimeMinutes` with `limits.hours` (e.g. `120` for a 2h limit) or reduce `limits.hours` to `1` | #5 / long runs | Minutes | `factory/runtime.yaml:25` currently 60 vs `limits.hours: 2` at line 60. Router enforces `timeout` itself. |
| 4 | Add/keep runner `setupCommands` installing Bun (`command -v bun || npm install -g bun@1.5.0`) and verify its timeout | Tooling reliability | Minutes | Hosted successful run worked via agent installing Bun; making setup explicit reduces variance. Pair with timeout fix so a slow install does not get killed at the default timeout. |
| 5 | Verify `server.publicUrl`/Cloudflare Tunnel health during deploys; avoid restarting the Control Plane while runs are active; confirm tunnel retries/keepalive | #3 | Operations | One run with #4 coincided with `SERVER_STOPPED`. If the gateway is unreachable, per-sandbox connector fallback (code fix below) should use direct keys with a warning rather than fail Pi. |

### Application-code changes, ranked

1. **Safe clone retries and workspace cleanliness (low effort, high impact; fixes #2).**
   In `workspace-snapshot.ts`, before every clone retry either clean the partial clone (safe because
   no user work exists before hydration) or avoid retrying into a non-empty directory; capture and
   report the **first** failure, not the secondary `destination path already exists` error. Add a
   pre-clone check that `workspaceDir` is empty (or has only expected entries) and fail/retry
   allocation with a clear code. Ensure mirror/moved-repo fallbacks also clean up.

2. **Allocate readiness preflight and check ignored results (low-medium effort, high impact;
   fixes/contains #1 and #4 and #5).**
   In `ComputeSdkSandboxProvider.allocate`:
   - Check the exit code and stderr of `mkdir -p <workspaceDir>`; currently ignored.
   - Run a cheap preflight after create (with timeouts): `/bin/sh -c 'command -v sh && command -v
     git'` or `sh -c true`, verify workspace is empty, verify runtime dir root is writable (e.g.
     `id -u`, `test -w /run`/create runtime dir, or test `/tmp` fallback), and optionally check the
     template's harness binary (`command -v pi`).
   - If preflight fails, classify it (shell missing vs non-root runtime dir vs non-empty workspace),
     release the sandbox, and either retry allocation (next provider/placement) with backoff or throw
     a typed transient error. Do not return a handle for an unusable sandbox.
   - Call the SDK's `getInfo()` (not currently in `ComputeSdkInstance`; add optional method) and
     attach `metadata.provider`, `region`, `image`, `placement`, `platformStatus` to the handle/run
     event for diagnosis.

3. **Make the harness runtime directory writable on every placement (low-medium effort, high
   impact; fixes #4).**
   Ensure parent dirs exist with mode `0700` before `putFiles`. Preferred: default to a
   user-writable path outside the workspace (e.g. `/tmp/.deepfactory/<harness>` or `$HOME`-based)
   or have the provider allocate/preflight `/run/factory` and fall back to a writable root when the
   sandbox user is non-root. Keep `runtimeDir` configurable so existing deployments can override.
   If `putFiles` gets EACCES, raise a classified transient sandbox error so the engine can retry on
   a fresh placement instead of failing the run as `RUN_EXECUTION_ERROR`.

4. **Pre-agent lifecycle retry with transient/fatal classification (medium effort, highest overall
   impact; fixes #1, #2, #3, #4).**
   Add a small retry boundary around allocate → model connect → hydrate → staging before any agent
   activity (or before any work that matters):
   - Classify transient infrastructure errors: `fork/exec /bin/sh`, `destination path ... already
     exists` (after cleaning), `daemond: ... permission denied` / EACCES on runtime dir, network
     clone failures, `ECONNREFUSED`/timeout to the model gateway, `sandbox_booting`/5xx/network
     errors from ComputeSDK. Do **not** retry auth failures, missing branch/commit, invalid repo,
     budget/limit errors, or invalid API keys.
   - On a transient pre-agent failure: release the sandbox, allocate a fresh one (so a bad placement
     is replaced), emit a non-fatal diagnostic event with attempt/class, and retry up to a small
     cap (e.g. 3 total attempts, exponential backoff with jitter). Preserve the final error only
     after attempts are exhausted; include the first attempt's cause in logs/events.
   - Keep model session/budget state consistent across attempts (don't double-count rejected test
     calls; close/rewrite routes as needed). Do not retry after `AGENT_ACTIVITY` without explicit
     user action because of duplicate model spend/side effects.

5. **Per-sandbox model connectivity and agent-start classification (low-medium effort, high
   impact; fixes #3).**
   - Include sandbox identity (`handle.sandboxId` or sandbox target metadata) in `ModelConnector`'s
     test cache key (`model-access.ts:91-95`), or re-test on each new ComputeSDK sandbox. If the
     test fails, the existing fallback returns direct provider keys with the `MODEL_CALLED_BY_AGENT`
     warning instead of leaving Pi with a dead gateway URL.
   - Classify Pi's `auto_retry_start`/`agent_end` connection errors when no `AGENT_ACTIVITY`
     occurred (`HARNESS_REPORTED_FAILURE` with `Connection error`/`ECONNREFUSED`/`ETIMEDOUT`) as
     transient; retry the pre-agent phase/fresh sandbox (or at least requeue the message once).
     Record the redacted target host/route used in `models.json` for observability.
   - Optionally stage a Pi `settings.json` in `${runtimeDir}/agent/settings.json` (global Pi
     settings path is `$PI_CODING_AGENT_DIR/settings.json`) with a slightly longer retry budget
     (e.g. more retries / larger base delay) for transient connection errors. Keep capped so real
     failures still fail promptly.

6. **Explicit timeouts everywhere and align limits (low effort, medium-high impact; hardens #5).**
   - Pass `limits.hours` remaining-time (capped to safe integer) to agent `execStream` so the
     provider timeout never undercuts DeepFactory's run limit; update `DEFAULT_EXEC_TIMEOUT_MS`
     accordingly.
   - Give `getFiles`, binary `putFiles` chunks, `setupCommands`, and `mkdir` explicit generous
     timeouts (e.g. 5 min for file operations/setup, with clear timeout errors) or reuse the
     remaining run timeout. Log when the SDK's tracked-process fallback path reduces a >790s timeout
     to 790s.
   - Make `setupCommands` failures observable in run events (they are already warnings) and ensure
     tooling installs have enough time; document the `lifetimeMinutes` vs `limits.hours` relationship.
   - Add retry/backoff for idempotent filesystem writes or small staged-file uploads on transient
     network errors if safe.

7. **Observability and failure classification (low-medium effort, high diagnostic value).**
   Attach to each run/sandbox event: ComputeSDK `metadata.provider`, `region`, `image`,
   `platformStatus`, sandbox `id -u`, shell path, workspace empty check, runtime dir writability,
   allocate/setup timings, attempt number, and classified error code (e.g.
   `COMPUTESDK_SHELL_MISSING`, `COMPUTESDK_WORKSPACE_NOT_EMPTY`, `COMPUTESDK_RUNTIME_DIR_EACCES`,
   `COMPUTESDK_CLONE_FAILED`, `COMPUTESDK_STAGING_FAILED`, `AGENT_MODEL_CONNECTION`). This lets the
   team measure flake rate by provider placement and decide `providerOrder` from data.

8. **Provider hints and config surface (low effort, medium impact).**
   Extend `resolveRunner` (`computesdk-provider.ts:160-187`) to accept `x-computesdk.providerOrder`
   and optionally `x-computesdk.lifetimeMinutes`, and validate configured template/module
   combinations. Add an explicit provider option for runtime dir/preflight policy if needed.

9. **Upstream ComputeSDK follow-up (low effort, medium impact).**
   Report to ComputeSDK: (a) `fork/exec /bin/sh` / shell not ready on some placements even after
   `status: running`; (b) files API returns `permission denied` when parent `/run` is not writable
   by non-root sandbox user (provide a documented writable runtime dir or ensure template contract);
   (c) default command timeout 60s and daemond timeout error prefix; (d) expose readiness/health
   signal or provider metadata on create response so clients can preflight cheaply; (e)
   `process_runtime_unavailable` silent timeout reduction. Consider upgrading `computesdk` when a
   fix lands.

---

## 5. Local reproductions and tests that pin the behaviour

### Verified in this investigation

- `bun test packages/adapter-sandbox-computesdk/test/computesdk-provider.test.ts
  packages/core/test/pi-harness.test.ts`: **21 pass, 6 skipped (real Pi Docker tests), 0 fail**.
- Temporary `/tmp` reproduction (not committed; no app source/tests modified) confirmed:
  - `ComputeSdkSandboxProvider.allocate` returns a handle even when the fake instance exits 127
    with `fork/exec /bin/sh: no such file or directory` for `mkdir -p`.
  - `ComputeSdkSandboxProvider.putFiles` propagates filesystem error text unchanged (the
    `daemond: write ... permission denied` shape observed in hosted runs).
  - `hydrateWorkspaceRepo` with base branch `main` performs two in-place clone attempts after a
    simulated first-attempt DNS failure, ending with
    `Failed to clone repository '...': fatal: destination path '.' already exists and is not an
    empty directory.`
- Investigation sandbox inspection: Debian 12, `uid=0(root)`, `/bin/sh -> dash`, `/run` mode
  `0755`, `/run/factory/pi` root-owned; Pi `1.11.0` installed; staged Pi `models.json` pointed at
  the hosted `/model-gateway/...` route.

### Recommended unit tests (fake providers/SDK instances, fast, hermetic)

1. **`computesdk-provider.test.ts` additions**
   - `allocate` fails fast (and releases the instance) when `mkdir -p` returns non-zero or when
     `sh -c 'exit 0'` readiness probe fails; assert release called, no handle returned.
   - `allocate` detects non-empty workspace via fake `ls -A` output and returns/throws a classified
     `COMPUTESDK_WORKSPACE_NOT_EMPTY` error (or retries with a new fake instance).
   - `allocate` passes explicit timeouts to `mkdir`, readiness probe, and each `setupCommand`, and
     marks setup failure warning.
   - `putFiles` maps EACCES/`permission denied` to a classified transient error; `getFiles` passes an
     explicit timeout; binary `putFiles` passes timeout.
   - `resolveRunner` propagates `x-computesdk.providerOrder`/size/modules; create options include
     `providerOrder`/`timeout` as expected.
   - Fake `getInfo()` metadata is copied onto handle metadata/warning for observability.
2. **`workspace-snapshot` tests (using a fake `SandboxProvider`)**
   - First clone fails after partially populating the workspace; assert second attempt is only made
     after cleanup, or assert the original error is preserved and no second in-place clone happens.
   - Test main-branch fallback (`baseBranch: main`, no commit), mirror fallback (`repoCache` with
     fake local sandbox), and moved-repo retry: none should produce `destination path '.' already
     exists` from an internal retry.
   - Pre-existing non-empty workspace produces a clear, classified pre-clone error.
3. **`cloud-agent-runner` / pre-agent retry tests (fake sandbox provider)**
   - Allocate throws transient `fork/exec /bin/sh` once then succeeds: assert first sandbox released,
     second allocated, retry event recorded, run proceeds.
   - `hydrateWorkspaceRepo` throws transient clone error once then succeeds on a fresh sandbox:
     assert retry, no partial-state reuse, and successful run.
   - Staging `putFiles` throws permission denied once then succeeds on new placement: assert retry
     (if configured) or classified error; fatal branch-not-found is not retried.
   - Pi reports `agent_end` failed with `Connection error.: AggregateError (ECONNREFUSED)` and no
     `AGENT_ACTIVITY`: assert classified transient and one fresh-sandbox retry; after a successful
     `assistant_text`/tool event, assert no automatic blind retry.
4. **`model-access` tests**
   - Two connects with the same `targetRef` but different `handle.sandboxId` both run the
     connectivity test (or cache includes sandbox identity).
   - Gateway unreachable test falls back to real `authEnv` with `MODEL_CALLED_BY_AGENT` warning and
     does not leave `models.json` pointing at the dead session URL.
   - Optional test that requested base URL appears in staged `models.json` for Pi.
5. **`pi-harness.test.ts` additions**
   - Parse `auto_retry_start` + `agent_end` with connection-refused text; assert summary/classification
     and that retry events are non-fatal.
   - Verify staged `settings.json` path/content if retry settings mitigation is added.

### Integration/diagnostic check (opt-in, skipped without key)

Add an opt-in test or script `packages/adapter-sandbox-computesdk/test/live-computesdk.test.ts`
(or `scripts/computesdk-diagnostic.ts`) gated on `COMPUTESDK_API_KEY` / `COMPUTESDK_DIAGNOSTIC=1`:

- Allocate N sandboxes concurrently (e.g. 10-20) using the configured template `pi`/provider order.
- Record `getInfo()` metadata (provider, region, image, placement) and run inside each:
  `sh -c 'echo ok'`, `id -u`, `ls -A /workspace`, `mkdir -p /run/factory/pi && test -w /run/factory/pi`,
  `command -v pi`, and a tiny `curl`/`fetch` reachability check to `server.publicUrl` model gateway
  (redacted output).
- Release all sandboxes; print pass/fail matrix by provider/region and shell/user/workspace/runtime
  dir status. This directly reproduces the 1-in-2/1-in-3 placement failure rate and identifies
  which providers fail, without touching production runs.
- Another optional check can run a no-op Pi "Say hello" against a test model session to measure
  gateway `ECONNREFUSED` rate from each provider placement.

---

## 6. Follow-up ticket breakdown (small, independently shippable slices)

Each code slice should include tests and the matching Fumadocs updates per the repo docs contract
(primarily `apps/web/content/docs/self-hosting/sandbox-providers/computesdk.mdx`,
`self-hosting/runtime-yaml.mdx`, `foundry-config/runners-and-sandboxes.mdx`, and
`reference/environment-variables.mdx` where config keys change).

### CF-1 — Safe clone retry and pre-clone workspace check
- **Scope:** `packages/core/src/workspace-snapshot.ts` `hydrateWorkspaceRepo` (and tests).
- **Changes:** never retry clone into a non-empty workspace; clean partial clone artifacts before
  retry (only before any user work exists) or fail with a clear error; preserve/log the first
  attempt's error; verify workspace emptiness before initial clone (or return a typed
  `workspace_not_empty` error). Apply same rule to mirror/moved-repo retries.
- **Acceptance criteria:**
  - Fake-provider tests reproduce first-failure-then-destination-exists scenario; the code does not
    emit the secondary destination-exists error from an internal retry.
  - First failure message/cause is retained in the thrown error/log metadata.
  - Genuinely non-empty pre-clone workspace produces a clear error and no partial clone.

### CF-2 — ComputeSDK allocate preflight and error classification
- **Scope:** `packages/adapter-sandbox-computesdk/src/computesdk-provider.ts` + tests.
- **Changes:** check `mkdir` exit code; run shell/workspace/runtime-dir preflight probes with
  timeouts; fetch and expose `getInfo()` provider/region/image metadata; classify failures
  (`computesdk.shell-missing`, `computesdk.workspace-not-empty`,
  `computesdk.runtime-dir-unwritable`, `computesdk.setup-command-failed`); release unusable
  sandboxes before throwing.
- **Acceptance criteria:**
  - Unit tests with fake instances prove `allocate` rejects/releases a sandbox whose `mkdir` or
    shell probe fails, and accepts a healthy one.
  - Handle metadata includes actual provider/region/image when fake `getInfo` returns it.
  - `providerOrder`, timeouts, and setup warnings are asserted.

### CF-3 — Pre-agent retry boundary in Cloud Agent Run engine
- **Scope:** `packages/core/src/cloud-agent-runner.ts` (and small classifier module/tests).
- **Changes:** wrap allocate → model connect → hydrate → staging in capped retry with fresh
  sandbox, backoff/jitter, and transient/fatal classification; emit non-fatal retry/diagnostic
  events; ensure release of failed sandboxes and correct cleanup of model routes/turn state; never
  retry fatal auth/branch/budget errors.
- **Acceptance criteria:**
  - Fake provider tests: transient shell/clone/staging/model-connect failures retry on a new
    sandbox and eventually succeed; failed sandboxes are released; attempts capped.
  - Fatal missing-branch/auth errors fail on first attempt without retry.
  - No retry after `AGENT_ACTIVITY` without explicit retry.

### CF-4 — Writable runtime directory for harnesses across placements
- **Scope:** `packages/core/src/cloud-agent-runner.ts` / harness staging / `computesdk-provider.ts`
  + docs/config.
- **Changes:** choose/ensure a user-writable runtime dir outside workspace (e.g. fallback from
  `/run/factory/<harness>` to `/tmp/.deepfactory/<harness>` or provider-preflight-created dir with
  `0700`); create parents before writes; map EACCES to classified transient error.
- **Acceptance criteria:**
  - Fake non-root filesystem returning EACCES at `/run/factory/pi` does not fail the run; staging
    succeeds in the fallback dir or provider retries a writable placement.
  - `assertStagedOutsideWorkspace` still passes; files are not inside `/workspace`.
  - Docs show the override and default behavior.

### CF-5 — Per-sandbox model connectivity + Pi connection retry/classification
- **Scope:** `packages/core/src/model-access.ts`, `packages/core/src/pi-harness.ts`,
  `packages/core/src/cloud-agent-runner.ts` + tests.
- **Changes:** include sandbox identity in `ModelConnector` test cache (or test every ComputeSDK
  sandbox); fall back to direct keys with warning when connectivity fails; classify Pi
  `Connection error`/`ECONNREFUSED`/`ETIMEDOUT` with no `AGENT_ACTIVITY` as transient and retry
  pre-agent phase; optionally stage Pi `settings.json` retry configuration; record redacted target
  host.
- **Acceptance criteria:**
  - Two sandboxes with the same `targetRef` both run the model connectivity test.
  - Unreachable gateway test returns direct-key access with `MODEL_CALLED_BY_AGENT` warning.
  - Pi no-activity connection failure triggers transient classification/retry; activity present
    does not.

### CF-6 — Align timeouts and sandbox lifetime
- **Scope:** `packages/adapter-sandbox-computesdk/src/computesdk-provider.ts`,
  `packages/core/src/cloud-agent-runner.ts`, `factory/runtime.yaml`, docs.
- **Changes:** pass remaining run timeout to agent exec; explicit timeouts for `getFiles`,
  binary `putFiles`, `setupCommands`, `mkdir`; document/align `DEFAULT_EXEC_TIMEOUT_MS`,
  `limits.hours`, `lifetimeMinutes`; surface SDK tracked-process fallback/timeout warning if
  possible.
- **Acceptance criteria:**
  - Unit tests assert timeouts are passed to all provider operations.
  - Default config no longer has sandbox lifetime (60m) or exec timeout (60m) shorter than the
    120m run limit (or docs/config clearly choose 1h consistently).
  - Long-run timeout paths produce clear classified errors.

### CF-7 — Failure observability and classification metadata
- **Scope:** provider handle metadata, cloud-agent-runner events/run error codes, possibly API/UI
  display/tests/docs.
- **Changes:** record ComputeSDK provider/region/image/placement, uid, shell/preflight results,
  attempt count, and classified error codes; add lightweight metrics/log summary; keep secrets
  redacted.
- **Acceptance criteria:**
  - Failed runs expose provider/region/image and a classification code in stored events/run record
    (or logs) without leaking secrets.
  - Tests cover metadata mapping and redaction.
  - Docs/API docs updated if a public field is added.

### CF-8 — Opt-in live ComputeSDK diagnostic sweep
- **Scope:** new opt-in integration test or script under `packages/adapter-sandbox-computesdk/test/`
  (or `scripts/`) + contributing docs.
- **Changes:** allocate N sandboxes, check shell/user/workspace/runtime-dir/pi/gateway reachability,
  print per-provider matrix, destroy all; skipped in normal `bun test`/CI without key.
- **Acceptance criteria:**
  - Running with `COMPUTESDK_API_KEY` and `COMPUTESDK_DIAGNOSTIC=1` produces a provider matrix and
    cleans up every sandbox (even on failure).
  - Normal CI without the env key skips cleanly.
  - Results can be used to choose `providerOrder`.

### CF-9 — Deployment hardening and docs
- **Scope:** `factory/runtime.yaml`, docs (`computesdk.mdx`, `runtime-yaml.mdx`,
  `runners-and-sandboxes.mdx`, troubleshooting).
- **Changes:** after diagnostic sweep, set recommended `providerOrder`/size, `runtimeDir`
  workaround if not yet code-fixed, lifetime alignment, and add troubleshooting rows for
  `fork/exec /bin/sh`, destination-exists clone retry, `permission denied /run/factory`, and Pi
  `ECONNREFUSED` with gateway fallback guidance.
- **Acceptance criteria:** fresh deploy uses coherent limits/lifetime/runtime dir; docs explain
  each symptom and the safe workaround; config validation tests pass if new keys/hints added.

### CF-10 — Upstream ComputeSDK report/upgrade check
- **Scope:** external issue/report + dependency check; no runtime code required.
- **Changes:** send findings on shell/readiness race, non-root `/run` write failures, default
  command timeout prefixes, provider metadata/readiness API, and silent 790s timeout fallback; check
  whether newer `computesdk`/runtime fixes any of these.
- **Acceptance criteria:** issue linked in tracking; decision recorded whether to bump `computesdk`
  lockfile version (with full verification if bumped).

---

## 7. Evidence gaps / data to collect from the hosted deployment

1. Actual ComputeSDK provider/region/image/user for each failed run — not currently recorded by
   DeepFactory; add `getInfo()` metadata first (CF-2/CF-7).
2. Full first error in clone failures — currently hidden by the in-place retry bug (CF-1).
3. Hosted `server.publicUrl`/tunnel state and deploy timeline correlated with run timestamps around
   `ECONNREFUSED` and `SERVER_STOPPED` events.
4. Whether the hosted factory sets `sandbox.providerOrder`, `sandbox.lifetimeMinutes`, runner
   `setupCommands`, and `harnesses.adapters.*.runtimeDir` (repo defaults are no providerOrder and
   `lifetimeMinutes: 60`).
5. Which ComputeSDK platform/runtime version the hosted router runs (this sandbox installed
   `computesdk-runtime 0.1.0-rc.6`); confirm whether a newer platform fixes shell/readiness or
   runtime-dir issues.

---

## 8. Key code reference index

| Area | Reference |
| --- | --- |
| ComputeSDK provider allocate / put / get / exec | `packages/adapter-sandbox-computesdk/src/computesdk-provider.ts` `L189-246`, `L248-275`, `L277-328`, `L330-400` |
| ComputeSDK create options / timeout constant | `packages/adapter-sandbox-computesdk/src/computesdk-provider.ts` `L100-105`, `L198-212` |
| Clone retry / error | `packages/core/src/workspace-snapshot.ts` `L224-280` |
| Runtime dir defaults / Pi staging | `packages/core/src/pi-harness.ts` `L49`, `L84-109` |
| Pi retry/failure parsing | `packages/core/src/pi-harness.ts` `L174-188`, `L237-242` |
| Engine lifecycle / staging / agent failure | `packages/core/src/cloud-agent-runner.ts` `L2035-2099`, `L2217-2232`, `L2394-2530`, `L2584-2623` |
| Model connector / test cache | `packages/core/src/model-access.ts` `L42-97`, `L123-161` |
| Model gateway public URL | `packages/core/src/model-gateway.ts` `L181-224` |
| Runtime dir config mapping | `apps/cli/src/runtime.ts` `L127-161`; `apps/web/content/docs/self-hosting/runtime-yaml.mdx` `L131-155` |
| Run limits / lifetime defaults | `packages/core/src/run-limits.ts` `L4`; `factory/runtime.yaml` `L22-25`, `L56-60` |
| SDK platform create / command / files API | `node_modules/.bun/computesdk@4.2.5/node_modules/computesdk/dist/index.mjs` `L3659-3673`, `L3892-3913`, `L4043-4102`, `L4256-4317`, `L4355-4385` |
| SDK timeouts / request retry | `node_modules/.bun/computesdk@4.2.5/node_modules/computesdk/dist/index.mjs` `L3663-3676`, `L3700-3727` |
| JS daemond seed timeout default | `node_modules/.bun/daemond@0.1.12/node_modules/daemond/dist/runtime/seed-launcher.js` (`timeoutMs` default 60_000) |
| Pi retry defaults / error detail | Installed `pi` 1.11.0: `dist/core/settings-defaults.js`, `node_modules/@earendil-works/pi-ai/dist/utils/error-body.js`, `dist/utils/retry.js` |
