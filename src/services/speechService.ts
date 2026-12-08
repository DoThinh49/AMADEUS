import type { AudioTurnMetrics } from '../types/amadeus';
import {
  applyAffectProsody,
  formatEdgeRatePercent,
  formatEdgePitchHz,
  classifyFormantMouth,
  normalizeForSpeech,
  normalizeTranscriptLore,
  encodePcm16Wav,
} from './speechDsp';
import { SpeechAudioEngine } from './speech/audioEngine';
import { MicCaptureController } from './speech/micCapture';
import { SpeechPlaybackController } from './speech/playbackController';
import { createSentenceSpeaker } from './speech/sentenceSpeaker';
import type {
  LipSyncCallback,
  MicConfig,
  PcmTimeline,
  SentenceSpeaker,
  SpeakOptions,
  SpeechCallback,
  SpeechStateCallback,
} from './speech/types';
import { getAvailableVoices } from './speech/webSpeechFallback';

export {
  applyAffectProsody,
  formatEdgeRatePercent,
  formatEdgePitchHz,
  classifyFormantMouth,
  normalizeForSpeech,
  normalizeTranscriptLore,
  encodePcm16Wav,
};

export type {
  LipSyncCallback,
  MicConfig,
  PcmTimeline,
  SentenceSpeaker,
  SpeakOptions,
  SpeechCallback,
  SpeechStateCallback,
};

const audioEngine = new SpeechAudioEngine();
const playback = new SpeechPlaybackController(audioEngine);
const micCapture = new MicCaptureController(audioEngine, () => playback.stopSpeaking());

/**
 * Compatible static facade over modular speech capture, Web Audio DSP/lip-sync,
 * neural/PCM streaming playback, and sentence-level prefetching.
 */
export class SpeechService {
  static consumeLastSttMs(): number | null {
    return micCapture.consumeLastSttMs();
  }

  static getLastAudioMetrics(): AudioTurnMetrics {
    return playback.getLastAudioMetrics();
  }

  static isRecognitionSupported(): boolean {
    return micCapture.isRecognitionSupported();
  }

  static setMicConfig(config: MicConfig): void {
    micCapture.setMicConfig(config);
  }

  static getEffectiveGroqKey(): string {
    return micCapture.getEffectiveGroqKey();
  }

  static getMicAnalyser(): AnalyserNode | null {
    return micCapture.getMicAnalyser();
  }

  static initRecognition(
    onResult: SpeechCallback,
    onStateChange: SpeechStateCallback,
    onError?: (message: string) => void,
    onInterim?: (text: string) => void,
    onUtteranceEnd?: () => void
  ): boolean {
    return micCapture.initRecognition(onResult, onStateChange, onError, onInterim, onUtteranceEnd);
  }

  static startListening(): Promise<boolean> {
    return micCapture.startListening();
  }

  static stopListening(discard = false): void {
    micCapture.stopListening(discard);
  }

  static toggleListening(): boolean {
    return micCapture.toggleListening();
  }

  static startPushToTalk(): void {
    micCapture.startPushToTalk();
  }

  static stopPushToTalk(): void {
    micCapture.stopPushToTalk();
  }

  static getAvailableVoices(): Promise<SpeechSynthesisVoice[]> {
    return getAvailableVoices();
  }

  static isOutputDeviceSelectionSupported(): boolean {
    return (
      typeof window !== 'undefined' &&
      typeof AudioContext !== 'undefined' &&
      'setSinkId' in AudioContext.prototype
    );
  }

  static setOutputDevice(deviceId: string): Promise<boolean> {
    return audioEngine.setOutputDevice(deviceId);
  }

  static async listAudioOutputDevices(
    requestPermission = false
  ): Promise<{ deviceId: string; label: string }[]> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return [];
    }
    try {
      let devices = await navigator.mediaDevices.enumerateDevices();
      let outputs = devices.filter((d) => d.kind === 'audiooutput');
      if (requestPermission && outputs.length > 0 && !outputs.some((d) => d.label) && navigator.mediaDevices.getUserMedia) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach((track) => track.stop());
          devices = await navigator.mediaDevices.enumerateDevices();
          outputs = devices.filter((d) => d.kind === 'audiooutput');
        } catch {
          // Permission declined; fall back to whatever enumerateDevices exposed
        }
      }
      const seen = new Set<string>();
      return outputs
        .filter((d) => {
          if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') return false;
          if (seen.has(d.deviceId)) return false;
          seen.add(d.deviceId);
          return true;
        })
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label: d.label || `Audio Output #${idx + 1}`,
        }));
    } catch {
      return [];
    }
  }

  static getAnalyser(): AnalyserNode | null {
    return audioEngine.getAnalyser();
  }

  static isAcousticPlaybackActive(): boolean {
    return audioEngine.isAcousticPlaybackActive();
  }

  static addLipSyncListener(cb: LipSyncCallback): () => void {
    return audioEngine.addLipSyncListener(cb);
  }

  static speak(text: string, options: SpeakOptions = {}): Promise<void> {
    return playback.speak(text, options);
  }

  static createSentenceSpeaker(options: SpeakOptions): SentenceSpeaker {
    return createSentenceSpeaker(audioEngine, playback, options);
  }

  static fetchCachedFiller(
    options: SpeakOptions,
    variant = 0,
    signal?: AbortSignal
  ): Promise<Response | null> {
    return playback.fetchCachedFiller(options, variant, signal);
  }

  static warmFillerCache(options: SpeakOptions, variant = 0): Promise<void> {
    return playback.warmFillerCache(options, variant);
  }

  static stopSpeaking(): void {
    playback.stopSpeaking();
  }
}
