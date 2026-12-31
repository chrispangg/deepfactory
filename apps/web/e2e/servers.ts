/** Override the test-server port block (for example 4490) to run tests beside another local suite. */
const PORT_BASE = Number(process.env.DEEPFACTORY_E2E_PORT_BASE ?? 4390);
export const OPEN_URL = `http://127.0.0.1:${PORT_BASE + 1}`;
export const AUTH_URL = `http://127.0.0.1:${PORT_BASE + 2}`;
/** Runs `scripted-agent.ts` instead of the mock agent. */
export const SCRIPTED_URL = `http://127.0.0.1:${PORT_BASE + 3}`;
/** Runs `approvals-factory`, which asks for two approvals on a stage and one on a group. */
export const APPROVALS_URL = `http://127.0.0.1:${PORT_BASE + 4}`;
/** Serves the public demo as plain files. It has no API. */
export const DEMO_URL = `http://127.0.0.1:${PORT_BASE + 5}`;
/** Serves the public website as plain files. */
export const SITE_URL = `http://127.0.0.1:${PORT_BASE + 6}`;
/** Runs `parallel-factory`, where three stages run at the same time and two of them ask for approval. */
export const PARALLEL_URL = `http://127.0.0.1:${PORT_BASE + 7}`;
export const VIEWER_KEY = "e2e-viewer-key";
export const OPERATOR_KEY = "e2e-operator-key";
export const ADMIN_KEY = "e2e-admin-key";
