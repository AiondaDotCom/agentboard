// ---------------------------------------------------------------------------
// Open connections (WebSocket, MCP stream) outlive the check at their start.
// This closes them once their session, key or agent is no longer valid.
// ---------------------------------------------------------------------------

interface LiveConnection {
  isValid: () => boolean;
  close: () => void;
}

export class LiveConnections {
  private readonly connections = new Set<LiveConnection>();

  /** Returns a function that forgets the connection after it ended by itself. */
  add(isValid: () => boolean, close: () => void): () => void {
    const connection = { isValid, close };
    this.connections.add(connection);
    return () => { this.connections.delete(connection); };
  }

  closeInvalid(): void {
    for (const connection of [...this.connections]) {
      if (connection.isValid()) continue;
      this.connections.delete(connection);
      connection.close();
    }
  }
}
