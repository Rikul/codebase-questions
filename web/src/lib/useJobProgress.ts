import { useEffect, useRef, useState } from 'react';
import type { JobEvent } from '@cq/shared';

const RECONNECT_MS = 3000;

/** `receivedAt` lets a running step's time keep counting between events. */
export type LiveJobEvent = JobEvent & { receivedAt: number };

export function useJobProgress(jobId: string | null, onDone?: () => void) {
  const [ev, setEv] = useState<LiveJobEvent | null>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    setEv(null);
    if (!jobId) return;
    let stage: string | null = null;
    let es: EventSource;
    let retry = 0;
    const connect = () => {
      es = new EventSource(`/api/jobs/${jobId}/events`);
      es.onmessage = (m) => {
        const e = JSON.parse(m.data) as JobEvent;
        setEv({ ...e, receivedAt: Date.now() });
        // Results become readable when the job enters the background code-review stage; refresh once.
        const entered = e.stage !== stage;
        stage = e.stage;
        if (entered && e.stage === 'review' && !e.done) done.current?.();
        if (e.done) {
          es.close();
          done.current?.();
        }
      };
      // The connection dropped. The job may have finished meanwhile: a new connection starts with its
      // current state, and the refresh notices a repository that changed or is gone.
      es.onerror = () => {
        es.close();
        retry = window.setTimeout(() => {
          done.current?.();
          connect();
        }, RECONNECT_MS);
      };
    };
    connect();
    return () => {
      es.close();
      window.clearTimeout(retry);
    };
  }, [jobId]);
  return ev;
}
