/**
 * The program on the other end of a local connection. These types are public, so nothing here may
 * import a module of a runtime.
 */

/** The process on the other end of a Unix connection, read when the connection was accepted. */
export interface UnixPeer {
  readonly pid: number;
  /**
   * The absolute path of the file it runs. `null` when the process had already ended, or when the
   * system does not show it to this user.
   */
  readonly executable: string | null;
}

/** The process on the other end of a loopback connection, read when it was asked for. */
export interface LoopbackPeer extends UnixPeer {
  /** What the process calls itself. It may write anything here, unlike `executable`. */
  readonly name: string | null;
  readonly workingDirectory: string | null;
}
