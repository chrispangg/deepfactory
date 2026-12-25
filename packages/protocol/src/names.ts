/**
 * SpecFoundry is being renamed to DeepFactory. Both names work until a later major version, so an
 * upgrade doesn't need new settings, images or chat commands on the same day.
 *
 * This file holds both names. The rename script skips it, except for `RENAMED`.
 */

/** Turned on by the rename. From then on, `serve` lists the settings that still use their old names. */
const RENAMED: boolean = false;

const NEW_PREFIX = "DEEPFACTORY_";
const OLD_PREFIX = "SPECFOUNDRY_";

/** The Docker image sets these under their old names, so that either name in someone's Compose file beats them. */
const IMAGE_DEFAULTS = new Set(["HOST", "PORT", "FACTORY_DIR", "RUNTIME"]);

/**
 * Gives every setting that has one name the other name too, so code and `runtime.yaml` can use either.
 * If both are set, the new name wins. An empty value counts as not set.
 *
 * Returns the old names someone still uses.
 */
export function fillBothSettingNames(env: Record<string, string | undefined>): string[] {
  const settings = new Set<string>();
  for (const name of Object.keys(env)) {
    if (name.startsWith(NEW_PREFIX)) settings.add(name.slice(NEW_PREFIX.length));
    else if (name.startsWith(OLD_PREFIX)) settings.add(name.slice(OLD_PREFIX.length));
  }

  const oldNames: string[] = [];
  for (const setting of settings) {
    const newValue = env[NEW_PREFIX + setting];
    const oldValue = env[OLD_PREFIX + setting];
    const value = newValue || oldValue || (newValue ?? oldValue);
    if (value === undefined) continue;
    if (oldValue && !newValue && !IMAGE_DEFAULTS.has(setting)) oldNames.push(OLD_PREFIX + setting);
    env[NEW_PREFIX + setting] = value;
    env[OLD_PREFIX + setting] = value;
  }
  return RENAMED ? oldNames.sort() : [];
}

/** Variables for an agent's sandbox, under both names, because custom agents and hooks may read either. */
export function withBothSettingNames(env: Record<string, string>): Record<string, string> {
  const both = { ...env };
  fillBothSettingNames(both);
  return both;
}

const SANDBOX_IMAGE = /^(?:deepfactory|specfoundry)-agents:(.+)$/;

/**
 * The names the default sandbox image may have on a Docker host, starting with the one asked for.
 * Any other image has only its own name.
 */
export function sandboxImageNames(image: string): string[] {
  const tag = SANDBOX_IMAGE.exec(image)?.[1];
  if (!tag) return [image];
  return [...new Set([image, `deepfactory-agents:${tag}`, `specfoundry-agents:${tag}`])];
}

/** A `docker inspect` format that reads one of the app's own labels, such as `specfoundry.user`, under either name. */
export function labelFormat(label: string): string {
  const setting = label.slice(label.indexOf("."));
  return `{{or (index .Config.Labels "deepfactory${setting}") (index .Config.Labels "specfoundry${setting}")}}`;
}

/** Matches the app's name in a comment, such as `/deepfactory fix this`. */
export const MENTION_PATTERN = "[/@](?:deepfactory|specfoundry)";

/** The app's own accounts on code hosts. Their comments never start an agent. */
export const BOT_LOGINS = ["deepfactory", "specfoundry"].flatMap((name) => [name, `${name}-bot`, `${name}[bot]`]);

/** Hidden in the app's own comments, so it doesn't answer itself. */
export const COMMENT_ACK_MARKERS = ["<!-- deepfactory:ack -->", "<!-- specfoundry:ack -->"];
