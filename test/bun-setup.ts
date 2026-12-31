import { setDefaultTimeout } from "bun:test";

// Integration tests spawn CLI/server subprocesses and can run past Bun's 5s default under CI load.
setDefaultTimeout(20_000);
