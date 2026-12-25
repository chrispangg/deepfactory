/** What the app and its command are called. Every message reads them from here. */
export const APP_NAME = "DeepFactory";
export const COMMAND = "deepfactory";

/** The start of every environment variable. */
export const ENV_PREFIX = "DEEPFACTORY_";

/**
 * What stays on people's machines: `~/.config/<name>`, `<name>.*` in Git's settings, and `.<name>/`
 * in a repo. It already has the app's next name, so that renaming the app moves nothing there.
 */
export const SETTINGS_NAME = "deepfactory";
