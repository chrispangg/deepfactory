export const OPEN_URL = "http://127.0.0.1:4391";
export const AUTH_URL = "http://127.0.0.1:4392";
/** Runs `scripted-agent.ts` instead of the mock agent. */
export const SCRIPTED_URL = "http://127.0.0.1:4393";
/** Runs `approvals-factory`, which asks for two approvals on a stage and one on a group. */
export const APPROVALS_URL = "http://127.0.0.1:4394";
/** Serves the public demo as plain files. It has no API. */
export const DEMO_URL = "http://127.0.0.1:4395";
/** Serves the public website as plain files. */
export const SITE_URL = "http://127.0.0.1:4396";
/** Runs `parallel-factory`, where three stages run at the same time and two of them ask for approval. */
export const PARALLEL_URL = "http://127.0.0.1:4397";
export const VIEWER_KEY = "e2e-viewer-key";
/** Seeded shared Factory that operator and viewer both belong to. */
export const SHARED_FACTORY_ID = "ws-e2e-shared";
export const OPERATOR_KEY = "e2e-operator-key";
export const ADMIN_KEY = "e2e-admin-key";
export const SAM_KEY = "e2e-sam-key";
export const NORA_KEY = "e2e-nora-key";
