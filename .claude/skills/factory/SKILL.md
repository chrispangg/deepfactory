---
name: factory
description: Submit work to a DeepFactory workspace from a local checkout, poll run status, and manage runs and project board tasks. Use when the user asks to send a task to DeepFactory, check on a run, stop a run, message a running agent, list open human gates, or inspect/update workspace board tasks and workers.
---

# DeepFactory remote skill

The canonical playbook for this skill is `.cursor/skills/factory/SKILL.md` (the repo's existing skill location). Read it and follow it. In short:

- Configure `DEEPFACTORY_SERVER_URL` and `DEEPFACTORY_API_TOKEN` (and optionally `DEEPFACTORY_WORKSPACE_ID` for board tasks) from the environment. Never hardcode, echo, or commit the token.
- Run the helper from the repo root: `bun scripts/factory-agent.ts <run|list|status|stop|message|tasks|workers|workspaces> ...`. Every subcommand takes `--json` and `--help`.
- Read `.cursor/skills/factory/SKILL.md` for required configuration, one example per subcommand, error handling, and the Missing API notes before mutating anything.

## Safety rules (must always hold)

1. **Human approval gates can only be answered by a human — surface them, never try to answer or bypass them.**
2. **Confirm with the user before dispatching a run that costs money, and prefer read-only status calls otherwise.**
3. **Do not dispatch two runs against the same deliverable path at once.**
