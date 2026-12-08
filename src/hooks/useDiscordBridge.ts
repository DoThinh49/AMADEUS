import { useEffect, useRef, useState } from 'react';
import type { DiscordBridgeStatus, DiscordIncomingJob } from '../types/amadeus';
import { BackendService, type BackendHealth } from '../services/backendService';

export interface SendMessageOutcome {
  response: string;
  error?: string;
}

interface UseDiscordBridgeParams {
  callState: 'incoming' | 'connected' | 'disconnected';
  backendHealth: BackendHealth | null;
  isProcessing: boolean;
  isSpeaking: boolean;
  handleSendMessage: (text: string) => Promise<SendMessageOutcome | null>;
}

/**
 * Connects to the backend Discord Gateway SSE bridge once the call is active (`connected`),
 * drains incoming Discord channel messages sequentially so Kurisu never interrupts herself,
 * and posts her Vietnamese reply back into Discord.
 */
export function useDiscordBridge({
  callState,
  backendHealth,
  isProcessing,
  isSpeaking,
  handleSendMessage,
}: UseDiscordBridgeParams): { discordStatus: DiscordBridgeStatus | null } {
  const [discordStatus, setDiscordStatus] = useState<DiscordBridgeStatus | null>(null);
  const [queueVersion, setQueueVersion] = useState(0);
  const queueRef = useRef<DiscordIncomingJob[]>([]);
  const dispatchingRef = useRef(false);
  const handleSendRef = useRef(handleSendMessage);
  handleSendRef.current = handleSendMessage;

  // Poll initial Discord status whenever backend health becomes available
  useEffect(() => {
    if (!backendHealth) {
      setDiscordStatus(null);
      return;
    }
    let alive = true;
    BackendService.getDiscordStatus().then((st) => {
      if (alive && st) setDiscordStatus(st);
    });
    return () => {
      alive = false;
    };
  }, [backendHealth]);

  // Only open the SSE consumer while the user is in an active call (`connected`)
  // so unattended tabs on the incoming screen fall back cleanly to backend replies.
  useEffect(() => {
    if (!backendHealth || callState !== 'connected') return;
    if (typeof EventSource === 'undefined') return;

    const es = new EventSource(BackendService.getDiscordEventsUrl());

    const onStatus = (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data);
        if (parsed?.status) setDiscordStatus(parsed.status as DiscordBridgeStatus);
      } catch {
        // ignore malformed frame
      }
    };

    const onMessage = (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data);
        const job = parsed?.job as DiscordIncomingJob | undefined;
        if (!job?.jobId || !job?.prompt) return;
        if (queueRef.current.length >= 20) queueRef.current.shift();
        queueRef.current.push(job);
        setQueueVersion((v) => v + 1);
      } catch {
        // ignore malformed frame
      }
    };

    es.addEventListener('status', onStatus as EventListener);
    es.addEventListener('discord_message', onMessage as EventListener);

    return () => {
      es.removeEventListener('status', onStatus as EventListener);
      es.removeEventListener('discord_message', onMessage as EventListener);
      es.close();
    };
  }, [backendHealth, callState]);

  // Drain queued Discord messages one-by-one when Kurisu finishes speaking/processing
  useEffect(() => {
    if (callState !== 'connected') return;
    if (isProcessing || isSpeaking || dispatchingRef.current) return;
    if (queueRef.current.length === 0) return;

    const nextJob = queueRef.current.shift();
    if (!nextJob) return;
    dispatchingRef.current = true;

    void (async () => {
      try {
        const outcome = await handleSendRef.current(nextJob.prompt);
        await BackendService.postDiscordReply(
          nextJob.jobId,
          outcome?.response || '',
          outcome?.error
        );
      } catch (err) {
        await BackendService.postDiscordReply(
          nextJob.jobId,
          '',
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        dispatchingRef.current = false;
        if (queueRef.current.length > 0) {
          setQueueVersion((v) => v + 1);
        }
      }
    })();
  }, [callState, isProcessing, isSpeaking, queueVersion]);

  return { discordStatus };
}
