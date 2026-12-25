# Blueprint graph

- One graph for the chat (All stages → Open graph) and `/settings/admin/blueprint` (`apps/web/src/features/blueprints/components/blueprint-graph.tsx`), placed by `graph-layout.ts`, with the list of stages in its place on a phone.
- Layout, send-backs and used links: `apps/web/test/graph-layout.test.ts`.
- Opening it and picking a stage: `apps/web/e2e/{chat,control-plane}.e2e.ts`.

After changing the layout, also look at a Blueprint with nested groups and send-backs.
