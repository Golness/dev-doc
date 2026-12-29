/** A stable code survives transport; diagnostics must not expose paths or credentials. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}
