/** Something the person can fix: shown as it is, without a stack trace. */
export class Problem extends Error {
  /** The controller's code for it, if it came from there. */
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}
