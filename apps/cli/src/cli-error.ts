/** Ends the command with a message for the person who ran it. */
export class CliError extends Error {
  override readonly name = "CliError";
  constructor(
    message: string,
    /** 2 means that the command couldn't start, so nothing was sent or changed. */
    readonly exitCode = 2,
  ) {
    super(message);
  }
}
