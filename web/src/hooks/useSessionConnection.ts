/**
 * React binding for `SessionConnection`. Creates one instance per component
 * lifetime and mirrors its state into React via `subscribe`.
 */
import { useEffect, useState } from "react";
import {
  INITIAL_SESSION_CONNECTION_STATE,
  SessionConnection,
  clearStoredSession,
  warmUpSignalingServer,
} from "../lib/session-connection";

export function useSessionConnection(options: { resumeOnMount: boolean }) {
  // Lazy initializer guarantees exactly one instance per mount (unlike
  // useMemo, which React may discard and recompute).
  const [connection] = useState(() => new SessionConnection());
  const [state, setState] = useState(INITIAL_SESSION_CONNECTION_STATE);
  const { resumeOnMount } = options;

  useEffect(() => {
    const unsubscribe = connection.subscribe(setState);
    connection.attach();

    if (resumeOnMount) {
      // A tab that was reloaded (or discarded by the OS while the file
      // picker was open) gets back into its session automatically.
      if (!connection.resumeSavedSession()) warmUpSignalingServer();
    } else {
      clearStoredSession();
      warmUpSignalingServer();
    }

    return () => {
      unsubscribe();
      // Not `close()`: unmounting must not tell the server we left, or the
      // saved session could not be resumed after a reload.
      connection.detach();
    };
    // `resumeOnMount` is read once at mount on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection]);

  return {
    ...state,
    createSession: () => connection.createSession(),
    joinSession: (sessionId: string) => connection.joinSession(sessionId),
    close: () => connection.close(),
  };
}
