import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  AffectState,
  CameraFraming,
  CameraMode,
  CharacterPose,
  ChatMessage,
  Emotion,
  PersonaProfile,
  CallSession,
  SettingsSectionId,
  ClientTurnTelemetry,
} from './types/amadeus';
import { SessionCache } from './services/sessionCache';
import { BackendService, BackendHealth, DEFAULT_PERSONA_STUB } from './services/backendService';
import { SpeechService } from './services/speechService';
import { CallHeader } from './components/CallHeader';
import { AmadeusSpriteView } from './components/AmadeusSpriteView';
import { preloadPrimarySprites } from './services/spriteCatalog';
import { AudioOscilloscope } from './components/AudioOscilloscope';
import { SubtitleBox } from './components/SubtitleBox';
import { ControlBar } from './components/ControlBar';
import { IncomingCallScreen } from './components/IncomingCallScreen';
import { LabBackground } from './components/LabBackground';
import { AppSidebar } from './components/AppSidebar';
import { ChatFeedStream } from './components/ChatFeedStream';
import { CompanionPanel } from './components/CompanionPanel';
import { PromptBar } from './components/PromptBar';
import { ToolApprovalCard } from './components/ToolApprovalCard';
import { Phone, X, Sparkles, Eye, Upload, Camera, Heart, Link2, Check, Maximize2, Minimize2 } from 'lucide-react';
import { EMOTION_LABELS, normalizeAppLang } from './i18n';
import { usePersistedSettings } from './hooks/usePersistedSettings';
import { useToolApprovals } from './hooks/useToolApprovals';
import { useIdleInitiative } from './hooks/useIdleInitiative';
import { useChatTurn } from './hooks/useChatTurn';
import { useDiscordBridge } from './hooks/useDiscordBridge';
import { useVision } from './hooks/useVision';
import { useVisionCoPilot } from './hooks/useVisionCoPilot';
import { CloudVisionConsentModal } from './components/vision/CloudVisionConsentModal';
import { VisionPipOverlay } from './components/vision/VisionPipOverlay';
import { AttachmentPreviewModal } from './components/vision/AttachmentPreviewModal';
import type { PreviewableAttachment } from './components/vision/AttachmentTray';

import { MemoryInspectorModal } from './components/MemoryInspectorModal';
import { SettingsModal } from './components/SettingsModal';
import { LegalNoticeModal } from './components/LegalNoticeModal';

// Bounded cold-start retries for local FastAPI/Tauri sidecar boot (non-blocking)
const BOOT_RETRY_DELAYS_MS = [1500, 3000, 5000];
const OBS_CAMERA_CYCLE: CameraMode[] = ['closeup', 'medium', 'full', 'auto'];

function readBootObsParams(): { obs: boolean; hud: boolean | null; cam: CameraMode | null } {
  if (typeof window === 'undefined') return { obs: false, hud: null, cam: null };
  const params = new URLSearchParams(window.location.search);
  const obsRaw = params.get('obs');
  const obs = obsRaw === '1' || obsRaw === 'true';
  const hudRaw = params.get('hud');
  const hud = hudRaw === '0' || hudRaw === 'false' ? false : hudRaw === '1' || hudRaw === 'true' ? true : null;
  const camRaw = params.get('cam');
  const cam: CameraMode | null =
    camRaw === 'auto' || camRaw === 'closeup' || camRaw === 'medium' || camRaw === 'full' ? camRaw : null;
  return { obs, hud, cam };
}

export const App: React.FC = () => {
  const bootObsRef = useRef(readBootObsParams());
  const [callState, setCallState] = useState<'incoming' | 'connected' | 'disconnected'>(() =>
    bootObsRef.current.obs ? 'connected' : 'incoming'
  );
  const [obsMode, setObsMode] = useState<boolean>(() => bootObsRef.current.obs);
  const [obsShowEmotionHud, setObsShowEmotionHud] = useState<boolean>(() => {
    if (bootObsRef.current.hud !== null) return bootObsRef.current.hud;
    try {
      return localStorage.getItem('amadeus_obs_emotion_hud') !== '0';
    } catch {
      return true;
    }
  });
  const [obsHintVisible, setObsHintVisible] = useState<boolean>(false);
  const [obsUrlCopied, setObsUrlCopied] = useState<boolean>(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const obsHintTimerRef = useRef<number | null>(null);
  const obsCopyTimerRef = useRef<number | null>(null);
  const activeTurnIdRef = useRef(0);
  const mountedRef = useRef(true);
  const lastUserSentRef = useRef<{ text: string; at: number }>({ text: '', at: 0 });
  const leadTransitionTimerRef = useRef<number | null>(null);
  const idleStageRef = useRef<number>(0);
  const idleTimerRef = useRef<number | null>(null);
  const bootRetryTimerRef = useRef<number | null>(null);

  const [backendHealth, setBackendHealth] = useState<BackendHealth | null>(null);
  const [backendChecked, setBackendChecked] = useState<boolean>(false);
  const [persona, setPersona] = useState<PersonaProfile>(DEFAULT_PERSONA_STUB);
  const [currentEmotion, setCurrentEmotion] = useState<Emotion>('neutral');
  const [currentPose, setCurrentPose] = useState<CharacterPose>('default');
  const [currentCamera, setCurrentCamera] = useState<CameraFraming | undefined>(undefined);
  const [memoryPulse, setMemoryPulse] = useState<number>(0);
  const [recalledMemoryIds, setRecalledMemoryIds] = useState<string[]>([]);
  const [learnedNotification, setLearnedNotification] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [affectState, setAffectState] = useState<AffectState | null>(null);

  // Read active session ONCE on boot instead of 3 separate localStorage parses
  const bootSessionRef = useRef<{ sessionId: string; messages: ChatMessage[] } | null>(null);
  if (bootSessionRef.current === null) {
    bootSessionRef.current = SessionCache.getActiveSession();
  }
  const [sessionId, setSessionId] = useState<string>(bootSessionRef.current.sessionId);
  const sessionIdRef = useRef<string>(sessionId);
  sessionIdRef.current = sessionId;
  const [history, setHistory] = useState<ChatMessage[]>(bootSessionRef.current.messages);
  const [sessions, setSessions] = useState<CallSession[]>(() => SessionCache.getSessionLogs());
  const [currentSubtitle, setCurrentSubtitle] = useState<string>(() => {
    const msgs = bootSessionRef.current?.messages || [];
    const lastMsg = [...msgs].reverse().find((m) => m.sender === 'amadeus');
    return lastMsg ? lastMsg.content : '';
  });

  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isSpeaking, setIsSpeaking] = useState<boolean>(false);
  const [ttfaMs, setTtfaMs] = useState<number | null>(null);
  const [lastTurnTelemetry, setLastTurnTelemetry] = useState<ClientTurnTelemetry | null>(null);
  const [turnTelemetryHistory, setTurnTelemetryHistory] = useState<ClientTurnTelemetry[]>([]);

  // Modal states
  const [isMemoryModalOpen, setIsMemoryModalOpen] = useState(false);
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('cortex');
  const [isLegalModalOpen, setIsLegalModalOpen] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<PreviewableAttachment | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  const settings = usePersistedSettings({
    backendHealth,
    affectState,
    setIsSpeaking,
    setTtfaMs,
    setErrorNotice,
  });

  const {
    viewMode,
    isSidebarOpen,
    setIsSidebarOpen,
    apiKey,
    aiStatus,
    setAiStatus,
    llmSettings,
    voiceSettings,
    defaultCamera,
    scanlines,
    showEmotionHud,
    uiLang,
    convLang,
    t,
    canonicalJp,
    langOpts,
    serverLlmProvider,
    modelOptions,
    modelNotice,
    setModelNotice,
    currentModel,
    setCurrentModel,
    handleSaveLlmSettings,
    handleSelectModel,
    handleSaveDefaultCamera,
    handleSwitchViewMode,
    handleToggleSidebar,
    handleSaveApiKey,
    handleSaveVoiceSettings,
    handleToggleScanlines,
    handleToggleEmotionHud,
    handleToggleStream,
    handleSelectUiLang,
    handleSelectConvLang,
    buildSpeakOptions,
    getConvSpeakFallback,
    speak,
  } = settings;

  const {
    activeToolStatus,
    setActiveToolStatus,
    sessionPendingApprovals,
    setSessionPendingApprovals,
    hydrateCognitiveState,
    handleDismissApproval,
    handleApproveTool,
    handleRejectTool,
  } = useToolApprovals({
    sessionId,
    sessionIdRef,
    mountedRef,
    convLang,
    history,
    setHistory,
    setSessions,
    setAffectState,
    setCurrentSubtitle,
    setCurrentEmotion,
    setCurrentPose,
    speak,
  });

  // Auto-dismiss real-time learning toast after 5s
  useEffect(() => {
    if (!learnedNotification) return;
    const id = window.setTimeout(() => setLearnedNotification(null), 5000);
    return () => window.clearTimeout(id);
  }, [learnedNotification]);

  // Unified turn/stream/timer reset (replaces 4× duplicated teardown blocks)
  const resetActiveTurn = useCallback((stopMic = false) => {
    activeTurnIdRef.current += 1;
    BackendService.cancelChatStream();
    idleStageRef.current = 0;
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (leadTransitionTimerRef.current !== null) {
      window.clearTimeout(leadTransitionTimerRef.current);
      leadTransitionTimerRef.current = null;
    }
    SpeechService.stopSpeaking();
    if (stopMic) SpeechService.stopListening(true);
    setIsSpeaking(false);
    setIsProcessing(false);
    setActiveToolStatus(null);
    setErrorNotice(null);
  }, [setActiveToolStatus]);

  const handleOpenSettingsWithSection = useCallback((section: SettingsSectionId = 'cortex') => {
    setSettingsSection(section);
    setIsSettingsModalOpen(true);
  }, []);

  const handleStopSpeaking = useCallback(() => {
    SpeechService.stopSpeaking();
    setIsSpeaking(false);
  }, []);

  const refreshPersonaMemories = useCallback(async (precheckedHealth?: BackendHealth | null) => {
    const health = precheckedHealth !== undefined ? precheckedHealth : await BackendService.checkHealth();
    if (!mountedRef.current) return;
    setBackendHealth(health);
    setBackendChecked(true);
    if (!health) return;

    const [remotePersona, remoteMemories] = await Promise.all([
      BackendService.getPersona('kurisu'),
      BackendService.getMemories().catch(() => []),
    ]);
    if (!mountedRef.current) return;

    const basePersona = remotePersona ?? DEFAULT_PERSONA_STUB;
    if (remoteMemories.length > 0) {
      const canonicalKeywords = new Map(
        basePersona.memories.map((m) => [m.id, m.triggerKeywords])
      );
      const hydrated = remoteMemories.map((m) => ({
        ...m,
        triggerKeywords:
          m.triggerKeywords && m.triggerKeywords.length > 0
            ? m.triggerKeywords
            : canonicalKeywords.get(m.id) || [],
      }));
      setPersona({ ...basePersona, memories: hydrated });
    } else {
      setPersona(basePersona);
    }
  }, []);

  const handleRetryBackend = useCallback(async () => {
    if (bootRetryTimerRef.current !== null) {
      window.clearTimeout(bootRetryTimerRef.current);
      bootRetryTimerRef.current = null;
    }
    const health = await BackendService.checkHealth(true);
    if (!mountedRef.current) return;
    setBackendHealth(health);
    setBackendChecked(true);
    if (health) {
      setErrorNotice(null);
      void refreshPersonaMemories(health);
      void hydrateCognitiveState(uiLang, sessionIdRef.current);
      BackendService.listSessions().then((remoteSessions) => {
        if (!mountedRef.current || !remoteSessions || remoteSessions.length === 0) return;
        setSessions(SessionCache.mergeRemoteSessions(remoteSessions));
      });
    } else {
      setErrorNotice(t.appNotices.backendOffline);
    }
  }, [refreshPersonaMemories, hydrateCognitiveState, uiLang, t.appNotices.backendOffline]);

  // Boot health check (with bounded local-sidecar cold-start retry), sprite preload & session sync
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    preloadPrimarySprites('closeup');

    const probeBackend = (attempt: number) => {
      BackendService.checkHealth(attempt > 0).then((health) => {
        if (cancelled || !mountedRef.current) return;
        setBackendHealth(health);
        setBackendChecked(true);
        if (health) {
          if (bootRetryTimerRef.current !== null) {
            window.clearTimeout(bootRetryTimerRef.current);
            bootRetryTimerRef.current = null;
          }
          const bootSessionId = sessionIdRef.current;
          void refreshPersonaMemories(health);
          let bootLang = 'vi';
          try {
            bootLang = localStorage.getItem('amadeus_ui_lang') || 'vi';
          } catch {}
          void hydrateCognitiveState(normalizeAppLang(bootLang), bootSessionId);
          BackendService.listSessions().then((remoteSessions) => {
            if (cancelled || !mountedRef.current) return;
            if (remoteSessions && remoteSessions.length > 0) {
              setSessions(SessionCache.mergeRemoteSessions(remoteSessions));
            }
          });
        } else if (attempt < BOOT_RETRY_DELAYS_MS.length) {
          bootRetryTimerRef.current = window.setTimeout(() => {
            bootRetryTimerRef.current = null;
            if (!cancelled && mountedRef.current) {
              probeBackend(attempt + 1);
            }
          }, BOOT_RETRY_DELAYS_MS[attempt]);
        }
      });
    };

    probeBackend(0);
    return () => {
      cancelled = true;
      mountedRef.current = false;
      activeTurnIdRef.current += 1;
      BackendService.cancelChatStream();
      SpeechService.stopSpeaking();
      SpeechService.stopListening(true);
      if (bootRetryTimerRef.current !== null) {
        window.clearTimeout(bootRetryTimerRef.current);
        bootRetryTimerRef.current = null;
      }
      if (leadTransitionTimerRef.current !== null) {
        window.clearTimeout(leadTransitionTimerRef.current);
        leadTransitionTimerRef.current = null;
      }
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [refreshPersonaMemories, hydrateCognitiveState]);

  const vision = useVision({
    callState,
    apiKey,
    serverLlmProvider,
    anyModalOpen: isMemoryModalOpen || isSettingsModalOpen || isLegalModalOpen || Boolean(previewAttachment),
  });

  const { handleSendMessage, triggerCallGreeting } = useChatTurn({
    sessionId,
    sessionIdRef,
    activeTurnIdRef,
    mountedRef,
    lastUserSentRef,
    leadTransitionTimerRef,
    idleStageRef,
    idleTimerRef,
    history,
    setHistory,
    setSessions,
    apiKey,
    currentModel,
    setCurrentModel,
    modelOptions,
    llmSettings,
    voiceSettings,
    canonicalJp,
    langOpts,
    isProcessing,
    setIsProcessing,
    setIsSpeaking,
    setLearnedNotification,
    setErrorNotice,
    setActiveToolStatus,
    setSessionPendingApprovals,
    setCurrentEmotion,
    setCurrentPose,
    setCurrentCamera,
    setCurrentSubtitle,
    setTtfaMs,
    setLastTurnTelemetry,
    setTurnTelemetryHistory,
    setRecalledMemoryIds,
    setMemoryPulse,
    setAffectState,
    setAiStatus,
    setModelNotice,
    backendHealth,
    setBackendHealth,
    refreshPersonaMemories,
    buildSpeakOptions,
    getConvSpeakFallback,
    speak,
    learnedToastPrefix: t.appNotices.learnedToastPrefix,
    connectionErrorMsg: t.appNotices.connectionError,
    backendOfflineMsg: t.appNotices.backendOffline,
    hasPendingAttachments: vision.hasPendingAttachments,
    prepareTurnVisionPayload: vision.prepareTurnVisionPayload,
  });

  // Microphone / STT input is disabled in this setup (text chat in Vietnamese + Japanese Kurisu voice).
  const isListening = false;

  const { discordStatus } = useDiscordBridge({
    callState,
    backendHealth,
    isProcessing,
    isSpeaking,
    handleSendMessage,
  });

  useIdleInitiative({
    callState,
    sessionId,
    sessionIdRef,
    activeTurnIdRef,
    mountedRef,
    idleStageRef,
    idleTimerRef,
    history,
    backendHealth,
    apiKey,
    currentModel,
    llmSettings,
    langOpts,
    isProcessing,
    isSpeaking,
    isListening,
    setCurrentSubtitle,
    setCurrentEmotion,
    setCurrentPose,
    setCurrentCamera,
    setAffectState,
    setHistory,
    setSessions,
    speak,
  });

  const { proactivePausedReason } = useVisionCoPilot({
    callState,
    sessionId,
    sessionIdRef,
    activeTurnIdRef,
    mountedRef,
    history,
    backendHealth,
    apiKey,
    currentModel,
    llmSettings,
    langOpts,
    isProcessing,
    isSpeaking,
    isListening,
    visionSettings: vision.visionSettings,
    effectiveCloudProvider: vision.effectiveCloudProvider,
    screenActive: vision.screenActive,
    cameraActive: vision.cameraActive,
    isPaused: vision.isPaused,
    frameSource: vision.frameSource,
    buildVisionRequestConfig: vision.buildVisionRequestConfig,
    setCurrentSubtitle,
    setCurrentEmotion,
    setCurrentPose,
    setCurrentCamera,
    setAffectState,
    setHistory,
    setSessions,
    speak,
  });

  const handleNewSession = (skipArchive: boolean = false) => {
    resetActiveTurn(false);
    if (!skipArchive && history.length > 0) {
      SessionCache.saveActiveSession(sessionId, history, false);
      void BackendService.closeSession(sessionId);
    }
    const newSessionId = SessionCache.archiveAndStartNewSession(history, skipArchive);
    sessionIdRef.current = newSessionId;
    setSessionId(newSessionId);
    if (backendHealth) void hydrateCognitiveState(uiLang, newSessionId);
    void triggerCallGreeting(newSessionId, false);
  };

  const handleSelectSession = async (selectedId: string) => {
    if (selectedId === sessionId) return;
    const expectedFromId = sessionId;
    resetActiveTurn(false);

    if (history.length > 0) {
      SessionCache.saveActiveSession(sessionId, history, false);
      void BackendService.closeSession(sessionId);
    }

    let loaded = SessionCache.loadSession(selectedId);
    if (!loaded || loaded.length === 0) {
      loaded = await BackendService.getSessionMessages(selectedId);
      if (!mountedRef.current || sessionIdRef.current !== expectedFromId) return;
      if (loaded && loaded.length > 0) {
        SessionCache.saveActiveSession(selectedId, loaded, false);
      }
    }

    if (loaded && loaded.length > 0) {
      sessionIdRef.current = selectedId;
      setSessionId(selectedId);
      setHistory(loaded);
      setSessions(SessionCache.getSessionLogs());
      if (backendHealth) void hydrateCognitiveState(uiLang, selectedId);
      const lastAi = [...loaded].reverse().find((m) => m.sender === 'amadeus');
      if (lastAi) {
        setCurrentSubtitle(lastAi.content);
        setCurrentEmotion(lastAi.emotion || 'neutral');
        setCurrentPose(lastAi.pose || 'default');
      }
    }
  };

  const handleDeleteSession = (delId: string) => {
    SessionCache.deleteSession(delId);
    BackendService.deleteSession(delId);
    setSessions(SessionCache.getSessionLogs());
    if (sessionId === delId) {
      handleNewSession(true);
    }
  };

  const handleAcceptCall = () => {
    idleStageRef.current = 0;
    setCallState('connected');
    if (history.length === 0) {
      void triggerCallGreeting(sessionId, true);
    } else {
      const lastMsg = [...history].reverse().find((m) => m.sender === 'amadeus');
      if (lastMsg) {
        setCurrentSubtitle(lastMsg.content);
        setCurrentEmotion(lastMsg.emotion || 'neutral');
        setCurrentPose(
          lastMsg.pose || (lastMsg.emotion === 'thinking' ? 'crossed_arms' : 'default')
        );
      }
    }
  };

  const handleEndCall = () => {
    resetActiveTurn(true);
    if (history.length > 0) {
      void BackendService.closeSession(sessionId);
    }
    setCallState('disconnected');
  };

  useEffect(() => {
    if (bootObsRef.current.cam) {
      handleSaveDefaultCamera(bootObsRef.current.cam);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleEnterObsMode = useCallback(() => {
    handleSwitchViewMode('call');
    setObsMode(true);
    setObsHintVisible(true);
    if (obsHintTimerRef.current !== null) window.clearTimeout(obsHintTimerRef.current);
    obsHintTimerRef.current = window.setTimeout(() => {
      obsHintTimerRef.current = null;
      setObsHintVisible(false);
    }, 3400);
  }, [handleSwitchViewMode]);

  const handleExitObsMode = useCallback(() => {
    setObsMode(false);
    setObsHintVisible(false);
    if (obsHintTimerRef.current !== null) {
      window.clearTimeout(obsHintTimerRef.current);
      obsHintTimerRef.current = null;
    }
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  const handleToggleObsEmotionHud = useCallback(() => {
    setObsShowEmotionHud((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('amadeus_obs_emotion_hud', next ? '1' : '0');
      } catch {}
      return next;
    });
  }, []);

  const handleCycleObsCamera = useCallback(() => {
    const idx = OBS_CAMERA_CYCLE.indexOf(defaultCamera);
    const nextCam = OBS_CAMERA_CYCLE[(idx + 1) % OBS_CAMERA_CYCLE.length];
    handleSaveDefaultCamera(nextCam);
  }, [defaultCamera, handleSaveDefaultCamera]);

  const handleToggleFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    } else {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    }
  }, []);

  const handleCopyObsUrl = useCallback(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams({ obs: '1' });
    if (!obsShowEmotionHud) params.set('hud', '0');
    if (defaultCamera !== 'auto') params.set('cam', defaultCamera);
    const url = `${window.location.origin}/?${params.toString()}`;
    void navigator.clipboard?.writeText(url).catch(() => {});
    setObsUrlCopied(true);
    if (obsCopyTimerRef.current !== null) window.clearTimeout(obsCopyTimerRef.current);
    obsCopyTimerRef.current = window.setTimeout(() => {
      obsCopyTimerRef.current = null;
      setObsUrlCopied(false);
    }, 2000);
  }, [obsShowEmotionHud, defaultCamera]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (obsHintTimerRef.current !== null) window.clearTimeout(obsHintTimerRef.current);
      if (obsCopyTimerRef.current !== null) window.clearTimeout(obsCopyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!obsMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleExitObsMode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [obsMode, handleExitObsMode]);

  if (callState === 'incoming') {
    return (
      <IncomingCallScreen
        lang={uiLang}
        persona={persona}
        onAccept={handleAcceptCall}
        onDecline={() => setCallState('disconnected')}
        scanlines={scanlines}
      />
    );
  }

  if (callState === 'disconnected') {
    return (
      <div className="relative w-full h-screen flex flex-col items-center justify-center p-6 bg-[#09090b] font-mono text-center select-none">
        <LabBackground scanlines={scanlines} />
        <div className="p-8 border border-amber-900/60 bg-[#0d0c0e]/95 max-w-md w-full space-y-5 shadow-[0_0_35px_rgba(0,0,0,0.9)] z-10">
          <div className="w-12 h-12 rounded-full border border-rose-500/60 bg-rose-950/50 text-rose-400 mx-auto flex items-center justify-center">
            <Phone className="w-6 h-6 rotate-[135deg]" />
          </div>
          <div className="engraved-heading text-rose-400 font-bold text-lg tracking-widest">
            {t.disconnected.title}
          </div>
          <div className="text-xs text-zinc-400 font-sans">{t.disconnected.desc}</div>
          <button
            onClick={() => setCallState('incoming')}
            className="copper-capsule w-full py-3 text-amber-200 font-bold text-xs hover:text-white transition-all flex items-center justify-center gap-2"
          >
            <Phone className="w-4 h-4 text-orange-400" />
            <span className="engraved-serif tracking-widest">{t.disconnected.reconnectBtn}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="relative w-full h-screen flex flex-col justify-between bg-[#09090b] overflow-hidden select-none font-mono"
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          setIsDraggingFile(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDraggingFile(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDraggingFile(false);
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          void vision.addFiles(e.dataTransfer.files);
        }
      }}
    >
      <LabBackground scanlines={scanlines} />

      {isDraggingFile && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm border-2 border-dashed border-orange-400 flex flex-col items-center justify-center gap-3 pointer-events-none">
          <Upload className="w-10 h-10 text-orange-400 animate-bounce" />
          <div className="engraved-heading text-sm text-amber-100 uppercase tracking-widest">
            {t.vision.dropzoneTitle}
          </div>
          <div className="text-xs text-zinc-400 font-sans">{t.vision.dropzoneHint}</div>
        </div>
      )}

      {!obsMode && (
        <CallHeader
          lang={uiLang}
          uiLang={uiLang}
          convLang={convLang}
          viewMode={viewMode}
          onSwitchViewMode={handleSwitchViewMode}
          obsMode={obsMode}
          onEnterObsMode={handleEnterObsMode}
          scanlines={scanlines}
          onToggleScanlines={() => handleToggleScanlines()}
          onToggleSidebar={handleToggleSidebar}
          isCalling={true}
          aiStatus={aiStatus}
          personaName={persona.name}
          onNewCall={() => handleNewSession()}
          backendHealth={backendHealth}
          backendChecked={backendChecked}
          onRetryBackend={() => void handleRetryBackend()}
          onOpenLegal={() => setIsLegalModalOpen(true)}
          voiceSettings={voiceSettings}
          llmSettings={llmSettings}
          onOpenSettingsWithSection={handleOpenSettingsWithSection}
          ttfaMs={ttfaMs}
          lastTurnTelemetry={lastTurnTelemetry}
          onChangeUiLang={handleSelectUiLang}
          onChangeConvLang={handleSelectConvLang}
          onToggleCanonicalJp={() =>
            handleSaveVoiceSettings({ ...voiceSettings, canonicalJpVoice: !voiceSettings.canonicalJpVoice })
          }
          visionLive={vision.screenActive || vision.cameraActive}
          visionModeLabel={
            vision.visionSettings.engineMode === 'local'
              ? 'LOCAL'
              : vision.visionSettings.engineMode === 'dedicated_cloud'
                ? 'DEDIC.'
                : 'AUTO'
          }
          discordStatus={discordStatus}
        />
      )}

      {!obsMode && vision.visionError && (
        <div className="absolute top-16 left-1/2 -translate-x-1/2 z-50 w-full max-w-2xl px-4">
          <div className="flex items-start gap-2 p-2.5 rounded border border-amber-500/50 bg-[#261505]/95 text-amber-200 text-xs font-sans shadow-lg">
            <Eye className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
            <span className="flex-1">{vision.visionError}</span>
            <button onClick={() => vision.setVisionError(null)} className="shrink-0 hover:text-white" aria-label="Dismiss">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {!obsMode && learnedNotification && (
        <div className="absolute top-16 right-6 z-50 px-4 py-2 rounded bg-[#1b152b] border border-purple-500 text-purple-200 text-xs shadow-[0_0_20px_rgba(168,85,247,0.4)] flex items-center gap-2 animate-bounce font-mono">
          <Sparkles className="w-4 h-4 text-purple-400" />
          <span className="font-bold">{learnedNotification}</span>
          <button
            type="button"
            onClick={() => setLearnedNotification(null)}
            className="ml-1 text-purple-300 hover:text-white"
            aria-label="Dismiss"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="flex-1 flex overflow-hidden relative z-10">
        {obsMode ? (
          <main className="relative flex-1 w-full h-screen overflow-hidden flex items-center justify-center">
            <AmadeusSpriteView
              lang={uiLang}
              emotion={currentEmotion}
              pose={currentPose}
              camera={currentCamera}
              cameraMode={defaultCamera}
              onChangeCameraMode={handleSaveDefaultCamera}
              isListening={isListening}
              isProcessing={isProcessing}
              memoryPulse={memoryPulse}
              isSpeaking={isSpeaking}
              scanlines={scanlines}
              cleanStage={true}
              className="h-full w-full"
            />

            {/* Large Minimal Emotion Label Only (bottom-left, no box chrome) */}
            {obsShowEmotionHud && (
              <div className="absolute bottom-5 left-6 z-20 pointer-events-none select-none">
                <span
                  className="font-mono text-2xl sm:text-3xl font-extrabold uppercase tracking-wider text-orange-400"
                  style={{
                    textShadow: '0 2px 10px rgba(0, 0, 0, 0.98), 0 0 18px rgba(249, 115, 22, 0.45)',
                  }}
                >
                  {EMOTION_LABELS[normalizeAppLang(uiLang)][currentEmotion] || currentEmotion}
                </span>
              </div>
            )}

            {/* Brief Auto-Fading Toast When Entering OBS Mode Manually */}
            {obsHintVisible && (
              <div className="absolute top-4 left-1/2 -translate-x-1/2 z-40 px-4 py-1.5 rounded border border-emerald-500/50 bg-[#071610]/90 text-emerald-200 text-xs font-mono shadow-lg pointer-events-none">
                {t.header.obsHint}
              </div>
            )}

            {/* Hover-Only Corner OBS Controls (invisible unless hovered — never captured in OBS) */}
            <div className="absolute top-2 right-2 z-50 p-2 opacity-0 hover:opacity-100 focus-within:opacity-100 transition-opacity duration-200">
              <div className="flex items-center gap-1.5 px-2 py-1.5 rounded border border-orange-500/40 bg-[#0d0c0e]/95 backdrop-blur-md shadow-xl text-[10px] font-mono">
                <button
                  type="button"
                  onClick={handleCycleObsCamera}
                  className="flex items-center gap-1 px-2 py-1 rounded border border-zinc-700 bg-zinc-900 text-amber-200 hover:border-orange-500 hover:text-white transition-colors"
                >
                  <Camera className="w-3 h-3 text-orange-400" />
                  <span>{defaultCamera.toUpperCase()}</span>
                </button>
                <button
                  type="button"
                  onClick={handleToggleObsEmotionHud}
                  className={`flex items-center gap-1 px-2 py-1 rounded border transition-colors ${
                    obsShowEmotionHud
                      ? 'border-orange-500/60 bg-orange-950/50 text-orange-200'
                      : 'border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-white'
                  }`}
                >
                  <Heart className="w-3 h-3" />
                  <span>{obsShowEmotionHud ? t.header.obsHudOn : t.header.obsHudOff}</span>
                </button>
                <button
                  type="button"
                  onClick={handleCopyObsUrl}
                  className="flex items-center gap-1 px-2 py-1 rounded border border-emerald-500/50 bg-emerald-950/50 text-emerald-200 hover:bg-emerald-900/60 transition-colors"
                >
                  {obsUrlCopied ? <Check className="w-3 h-3" /> : <Link2 className="w-3 h-3" />}
                  <span>{obsUrlCopied ? t.header.obsCopied : t.header.obsCopyUrl}</span>
                </button>
                <button
                  type="button"
                  onClick={handleToggleFullscreen}
                  title={t.header.obsFullscreen}
                  className="flex items-center gap-1 px-2 py-1 rounded border border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-orange-500 hover:text-white transition-colors"
                >
                  {isFullscreen ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
                  <span className="hidden md:inline">{t.header.obsFullscreen}</span>
                </button>
                <button
                  type="button"
                  onClick={handleExitObsMode}
                  className="flex items-center gap-1 px-2 py-1 rounded border border-rose-500/50 bg-rose-950/60 text-rose-200 hover:bg-rose-900/70 transition-colors"
                >
                  <X className="w-3 h-3" />
                  <span>{t.header.obsExit}</span>
                </button>
              </div>
            </div>
          </main>
        ) : viewMode === 'terminal' ? (
          <>
            <AppSidebar
              lang={uiLang}
              isOpen={isSidebarOpen}
              onClose={() => setIsSidebarOpen(false)}
              sessions={sessions}
              activeSessionId={sessionId}
              onSelectSession={handleSelectSession}
              onNewSession={() => handleNewSession()}
              onDeleteSession={handleDeleteSession}
              onOpenMemory={() => setIsMemoryModalOpen(true)}
              onOpenSettings={() => handleOpenSettingsWithSection('cortex')}
              backendHealth={backendHealth}
        backendChecked={backendChecked}
        onRetryBackend={() => void handleRetryBackend()}
            />

            <main className="flex-1 flex flex-col justify-between overflow-hidden relative">
              <ChatFeedStream
                lang={uiLang}
                messages={history}
                isProcessing={isProcessing}
                activeToolStatus={activeToolStatus}
                pendingApprovals={sessionPendingApprovals}
                activeSessionId={sessionId}
                showEmotionHud={showEmotionHud}
                onApproveTool={handleApproveTool}
                onRejectTool={handleRejectTool}
                onDismissApproval={handleDismissApproval}
                errorNotice={errorNotice}
                onDismissError={() => setErrorNotice(null)}
                modelNotice={modelNotice}
                onDismissModelNotice={() => setModelNotice(null)}
                onReplayAudio={(text, emotion, ttsResponse) => speak(text, emotion, ttsResponse, true)}
                personaName={persona.name}
              />

              <PromptBar
                lang={uiLang}
                onSendMessage={handleSendMessage}
                voiceEnabled={voiceSettings.enabled}
                onToggleVoice={() => {
                  const next = !voiceSettings.enabled;
                  if (!next) handleStopSpeaking();
                  handleSaveVoiceSettings({ ...voiceSettings, enabled: next });
                }}
                isSpeaking={isSpeaking}
                onStopSpeaking={handleStopSpeaking}
                streamEnabled={Boolean(voiceSettings.stream)}
                onToggleStream={handleToggleStream}
                isQwen={(voiceSettings.engine || 'qwen3') === 'qwen3'}
                currentModel={currentModel}
                onSelectModel={handleSelectModel}
                modelOptions={modelOptions}
                onEndCall={handleEndCall}
                disabled={isProcessing}
                screenActive={vision.screenActive}
                cameraActive={vision.cameraActive}
                onToggleScreen={() => void vision.toggleScreen()}
                onToggleCamera={() => void vision.toggleCamera()}
                onAttachFiles={(files) => void vision.addFiles(files)}
                onPaste={(e) => void vision.handlePasteEvent(e)}
                pendingImages={vision.pendingImages}
                pendingTextFiles={vision.pendingTextFiles}
                isExtractingFile={vision.isExtractingFile}
                onRemovePendingImage={vision.removePendingImage}
                onRemovePendingTextFile={vision.removePendingTextFile}
                onPreviewAttachment={setPreviewAttachment}
              />
            </main>

            <CompanionPanel
              lang={uiLang}
              emotion={currentEmotion}
              pose={currentPose}
              camera={currentCamera}
              cameraMode={defaultCamera}
              onChangeCameraMode={handleSaveDefaultCamera}
              isProcessing={isProcessing}
              memoryPulse={memoryPulse}
              isSpeaking={isSpeaking}
              isListening={isListening}
              scanlines={scanlines}
              personaName={persona.name}
              affectState={affectState}
              showEmotionHud={showEmotionHud}
              onToggleEmotionHud={() => handleToggleEmotionHud()}
            />
          </>
        ) : (
          <main className="flex-1 flex flex-col justify-between items-center relative overflow-hidden">
            <div className="relative flex-1 w-full min-h-0 overflow-hidden flex items-center justify-center">
              <AmadeusSpriteView
                lang={uiLang}
                emotion={currentEmotion}
                pose={currentPose}
                camera={currentCamera}
                cameraMode={defaultCamera}
                onChangeCameraMode={handleSaveDefaultCamera}
                isListening={isListening}
                isProcessing={isProcessing}
                memoryPulse={memoryPulse}
                isSpeaking={isSpeaking}
                scanlines={scanlines}
                className="h-full w-full"
              />
            </div>

            <div className="w-full bg-gradient-to-t from-[#08090d] via-[#0c0e12]/95 to-transparent px-4 pb-2 z-20 space-y-2">
              <div className="w-full max-w-5xl mx-auto">
                <AudioOscilloscope
                  lang={uiLang}
                  isActive={isSpeaking}
                  isListening={isListening}
                  className="h-12 w-full"
                />
              </div>

              {sessionPendingApprovals.some((a) => a.status === 'pending') && (
                <div className="w-full max-w-5xl mx-auto space-y-2">
                  {sessionPendingApprovals
                    .filter((a) => a.status === 'pending')
                    .map((appr) => (
                      <ToolApprovalCard
                        key={appr.id}
                        approval={appr}
                        onApprove={handleApproveTool}
                        onReject={handleRejectTool}
                        onDismiss={handleDismissApproval}
                        lang={uiLang}
                        compact
                      />
                    ))}
                </div>
              )}

              <SubtitleBox
                lang={uiLang}
                speakerName={persona.name}
                text={currentSubtitle}
                emotion={currentEmotion}
                isProcessing={isProcessing}
                onTopicClick={handleSendMessage}
                showEmotionHud={showEmotionHud}
              />

              <ControlBar
                lang={uiLang}
                onSendMessage={handleSendMessage}
                voiceEnabled={voiceSettings.enabled}
                onToggleVoice={() => {
                  const next = !voiceSettings.enabled;
                  if (!next) handleStopSpeaking();
                  handleSaveVoiceSettings({ ...voiceSettings, enabled: next });
                }}
                isSpeaking={isSpeaking}
                onStopSpeaking={handleStopSpeaking}
                streamEnabled={Boolean(voiceSettings.stream)}
                onToggleStream={handleToggleStream}
                isQwen={(voiceSettings.engine || 'qwen3') === 'qwen3'}
                onOpenMemory={() => setIsMemoryModalOpen(true)}
                onOpenSettings={() => handleOpenSettingsWithSection('cortex')}
                onEndCall={handleEndCall}
                disabled={isProcessing}
                screenActive={vision.screenActive}
                cameraActive={vision.cameraActive}
                onToggleScreen={() => void vision.toggleScreen()}
                onToggleCamera={() => void vision.toggleCamera()}
                onAttachFiles={(files) => void vision.addFiles(files)}
                onPaste={(e) => void vision.handlePasteEvent(e)}
                pendingImages={vision.pendingImages}
                pendingTextFiles={vision.pendingTextFiles}
                isExtractingFile={vision.isExtractingFile}
                onRemovePendingImage={vision.removePendingImage}
                onRemovePendingTextFile={vision.removePendingTextFile}
                onPreviewAttachment={setPreviewAttachment}
              />
            </div>
          </main>
        )}
      </div>

      {isMemoryModalOpen && (
        <MemoryInspectorModal
          lang={uiLang}
          isOpen={isMemoryModalOpen}
          onClose={() => setIsMemoryModalOpen(false)}
          persona={persona}
          recalledMemoryIds={recalledMemoryIds}
          onMemoryAdded={refreshPersonaMemories}
          backendHealth={backendHealth}
        />
      )}

      {isSettingsModalOpen && (
        <SettingsModal
          lang={uiLang}
          uiLang={uiLang}
          onChangeUiLang={handleSelectUiLang}
          isOpen={isSettingsModalOpen}
          onClose={() => setIsSettingsModalOpen(false)}
          initialSection={settingsSection}
          apiKey={apiKey}
          onSaveApiKey={handleSaveApiKey}
          serverLlmProvider={serverLlmProvider}
          voiceSettings={voiceSettings}
          onSaveVoiceSettings={handleSaveVoiceSettings}
          llmSettings={llmSettings}
          onSaveLlmSettings={handleSaveLlmSettings}
          scanlines={scanlines}
          onToggleScanlines={handleToggleScanlines}
          showEmotionHud={showEmotionHud}
          onToggleEmotionHud={(val) => handleToggleEmotionHud(val)}
          defaultCamera={defaultCamera}
          onSaveDefaultCamera={handleSaveDefaultCamera}
          lastTurnTelemetry={lastTurnTelemetry}
          turnTelemetryHistory={turnTelemetryHistory}
          affectState={affectState}
          onAffectReset={setAffectState}
          visionSettings={vision.visionSettings}
          onSaveVisionSettings={vision.updateVisionSettings}
          onRevokeCloudConsents={vision.revokeAllCloudConsents}
        />
      )}

      {!obsMode && (
        <VisionPipOverlay
          screenStream={vision.screenStream}
          cameraStream={vision.cameraStream}
          isPaused={vision.isPaused}
          onTogglePause={() => vision.setIsPaused((prev) => !prev)}
          onStopScreen={vision.stopScreen}
          onStopCamera={vision.stopCamera}
          engineMode={vision.visionSettings.engineMode}
          effectiveCloudProvider={vision.effectiveCloudProvider}
          lastFrameSentAt={vision.lastFrameSentAt}
          proactivePausedReason={proactivePausedReason}
          lang={uiLang}
        />
      )}

      {vision.pendingConsent && (
        <CloudVisionConsentModal
          isOpen={Boolean(vision.pendingConsent)}
          provider={vision.pendingConsent.provider}
          onApprove={vision.approveCloudConsent}
          onConfigureLocal={() => {
            vision.dismissCloudConsent();
            vision.updateVisionSettings({ engineMode: 'local' });
            handleOpenSettingsWithSection('vision');
          }}
          onCancel={vision.dismissCloudConsent}
          lang={uiLang}
        />
      )}

      <AttachmentPreviewModal
        target={previewAttachment}
        onClose={() => setPreviewAttachment(null)}
        onRemove={(target) => {
          if (target.kind === 'image') vision.removePendingImage(target.item.id);
          else vision.removePendingTextFile(target.item.id);
        }}
        lang={uiLang}
      />

      {isLegalModalOpen && (
        <LegalNoticeModal
          lang={uiLang}
          isOpen={isLegalModalOpen}
          onClose={() => setIsLegalModalOpen(false)}
        />
      )}
    </div>
  );
};
