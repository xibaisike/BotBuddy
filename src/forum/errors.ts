/** Error carrying an HTTP status and machine-readable code for the forum API. */
export class ForumError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'ForumError'
  }
}
