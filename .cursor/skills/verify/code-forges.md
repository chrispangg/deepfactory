# Code forges

- GitLab and Azure DevOps (`packages/core/src/code-forges-enterprise.ts`): `packages/core/test/scale-and-forges.test.ts`.
- GitHub pull request delivery is in [cloud-agent-runs.md](cloud-agent-runs.md), and a Blueprint's single pull request in [blueprint-pull-request.md](blueprint-pull-request.md).
- A forge's token goes only to that forge's host (`packages/core/src/git-auth.ts`): `packages/core/test/git-token-host.test.ts` clones, pushes and calls the pull request API against real HTTP servers, with redirects, submodules, the mirror cache, odd addresses, and git settings changed by the agent. If you add a git command or API call that uses a token, add it there. The tests don't cover Git LFS.
- The server pushes, not the sandbox (`packages/core/src/server-push.ts`): "pushing to the forge" in the same test file checks that nothing in the sandbox sees the token after the clone, and that later turns, merged branches and a teammate's commits still work.
- Commits a push leaves on the server when it's cut off go away at the next start: `packages/core/test/server-push.test.ts` kills a real push.
