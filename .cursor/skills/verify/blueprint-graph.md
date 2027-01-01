# Blueprint graph

- One graph for the chat's Blueprint/Factory panel (header **Blueprint** or All stages → Open graph) and `/settings/admin/factory?view=blueprint` (`apps/web/src/features/blueprints/components/blueprint-graph.tsx`), placed by `graph-layout.ts`, with the collapsible `StageOutline` in its place on a phone.
- Layout, 32-stage nested groups, send-backs and used links: `apps/web/test/graph-layout.test.ts`.
- Opening it, inspecting stages, jumping to chat or Factory files: `apps/web/e2e/{chat,run-factory,control-plane}.e2e.ts`.
- Stages side by side, the merge they lead to, and lines that go around them: `apps/web/test/graph-layout.test.ts` and `apps/web/e2e/parallel-stages.e2e.ts`.

After changing the layout, also look at a Blueprint with nested groups and send-backs.

Dynamic workflow DAGs use the shared `src/components/plan-graph.tsx` + `src/lib/plan-graph-layout.ts` primitives (not `features/blueprints`): `apps/web/test/workflow-graph.test.ts`, `apps/web/e2e/chat.e2e.ts`.
