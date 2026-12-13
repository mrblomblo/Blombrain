import { transcribeAudioBlob } from "../api";
import { encodeToWav } from "../audio";
import type { SpeechProviderType } from "../types";
import { decodeBase64ToUint8Array } from "../utils/chatInputHelpers";

export interface VoiceRecorderHost {
  getCurrentDraftKey: () => string;
  getSelectedModel: () => string | null;
  appendDraftText: (draftKey: string, text: string) => void;
  getSttProvider: () => SpeechProviderType;
  isTauri: () => boolean;
  onError: (message: string | null) => void;
}

export class VoiceRecorder {
  isRecording = $state(false);
  isTranscribing = $state(false);

  private activeRecorder: MediaRecorder | null = null;
  private activeStream: MediaStream | null = null;
  private activeBrowserRec: any = null;
  private nativeRecordingActive = false;
  private recordingDraftKey: string | null = null;
  private isDestroyed = false;
  private host: VoiceRecorderHost;

  constructor(host: VoiceRecorderHost) {
    this.host = host;
  }

  destroy(): void {
    this.isDestroyed = true;
    this.isRecording = false;
    this.recordingDraftKey = null;

    if (this.nativeRecordingActive) {
      this.nativeRecordingActive = false;
      const invoke =
        typeof window !== "undefined"
          ? (window as any).__TAURI_INTERNALS__?.invoke
          : null;
      if (invoke) {
        void invoke("stop_audio_recording", {}).catch(() => {});
      }
    }

    if (this.activeBrowserRec) {
      try {
        this.activeBrowserRec.onresult = null;
        this.activeBrowserRec.onerror = null;
        this.activeBrowserRec.onend = null;
        this.activeBrowserRec.stop();
      } catch {
        // Ignore cleanup errors
      }
      this.activeBrowserRec = null;
    }

    if (this.activeRecorder) {
      try {
        this.activeRecorder.ondataavailable = null;
        this.activeRecorder.onstop = null;
        if (this.activeRecorder.state !== "inactive") {
          this.activeRecorder.stop();
        }
      } catch {
        // Ignore cleanup errors
      }
      this.activeRecorder = null;
    }

    if (this.activeStream) {
      try {
        this.activeStream.getTracks().forEach((t) => t.stop());
      } catch {
        // Ignore cleanup errors
      }
      this.activeStream = null;
    }
  }

  async toggle(): Promise<void> {
    if (this.isTranscribing || this.isDestroyed) return;

    if (this.isRecording) {
      this.isRecording = false;
      if (this.nativeRecordingActive) {
        this.nativeRecordingActive = false;
        const targetKey =
          this.recordingDraftKey ?? this.host.getCurrentDraftKey();
        this.recordingDraftKey = null;
        this.isTranscribing = true;
        try {
          const invoke = (window as any).__TAURI_INTERNALS__?.invoke;
          const b64 = (await invoke("stop_audio_recording", {})) as string;
          const wavBytes = decodeBase64ToUint8Array(b64);
          const wavFile = new File([wavBytes as BlobPart], "recording.wav", {
            type: "audio/wav",
          });
          const { text } = await transcribeAudioBlob(
            wavFile,
            wavFile.name,
            this.host.getSelectedModel(),
          );
          if (text.trim()) {
            this.host.appendDraftText(targetKey, text);
          }
        } catch (err: any) {
          if (!this.isDestroyed) {
            this.host.onError(
              `Voice recording failed: ${err?.message || "Check microphone and Speech settings."}`,
            );
          }
        } finally {
          this.isTranscribing = false;
        }
        return;
      }
      if (this.activeBrowserRec) {
        try {
          this.activeBrowserRec.stop();
        } catch {
          // Ignore stop errors
        }
        this.activeBrowserRec = null;
      }
      if (this.activeRecorder && this.activeRecorder.state !== "inactive") {
        this.activeRecorder.stop();
      }
      return;
    }

    this.host.onError(null);
    const SpeechRec =
      typeof window !== "undefined"
        ? (window as any).SpeechRecognition ||
          (window as any).webkitSpeechRecognition
        : null;

    const sttProvider = this.host.getSttProvider();
    if (sttProvider === "browser" && !SpeechRec) {
      this.host.onError(
        "Browser Web Speech API is unavailable in this environment. Configure a Local CLI or OpenAI-compatible STT provider in Settings -> Speech.",
      );
      return;
    }

    if (sttProvider === "browser" && SpeechRec) {
      try {
        const targetKey = this.host.getCurrentDraftKey();
        const rec = new SpeechRec();
        rec.continuous = true;
        rec.interimResults = false;
        rec.onresult = (event: any) => {
          let transcript = "";
          for (let i = event.resultIndex; i < event.results.length; i++) {
            if (event.results[i].isFinal) {
              transcript += event.results[i][0].transcript + " ";
            }
          }
          if (transcript.trim()) {
            this.host.appendDraftText(targetKey, transcript);
          }
        };
        rec.onerror = (ev: any) => {
          this.isRecording = false;
          this.activeBrowserRec = null;
          if (!this.isDestroyed && ev?.error && ev.error !== "aborted") {
            this.host.onError(`Voice input error: ${ev.error}`);
          }
        };
        rec.onend = () => {
          this.isRecording = false;
          this.activeBrowserRec = null;
        };
        this.activeBrowserRec = rec;
        this.isRecording = true;
        rec.start();
        return;
      } catch (err: any) {
        if (!this.isDestroyed) {
          this.host.onError(
            `Browser speech recognition unavailable: ${err?.message || "Unknown error"}`,
          );
        }
        return;
      }
    }

    // In Tauri desktop on Linux, use native PipeWire/ALSA recording directly to 16kHz WAV
    // (avoids WebKitGTK's broken GStreamer getUserMedia constraints).
    if (this.host.isTauri()) {
      try {
        const invoke = (window as any).__TAURI_INTERNALS__?.invoke;
        this.recordingDraftKey = this.host.getCurrentDraftKey();
        await invoke("start_audio_recording", {});
        if (this.isDestroyed) {
          void invoke("stop_audio_recording", {}).catch(() => {});
          this.recordingDraftKey = null;
          return;
        }
        this.nativeRecordingActive = true;
        this.isRecording = true;
      } catch (err: any) {
        if (!this.isDestroyed) {
          this.host.onError(
            `Microphone access denied or unavailable: ${err?.message || "Unknown error"}`,
          );
        }
        this.nativeRecordingActive = false;
        this.recordingDraftKey = null;
        this.isRecording = false;
      }
      return;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      this.host.onError(
        "Microphone recording requires HTTPS or localhost (browsers disable navigator.mediaDevices on insecure HTTP origins).",
      );
      return;
    }

    // MediaRecorder -> WAV -> Backend /api/speech/transcribe
    try {
      const targetKey = this.host.getCurrentDraftKey();
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (firstErr: any) {
        const msg = String(firstErr?.message || "");
        if (
          firstErr?.name === "OverconstrainedError" ||
          /invalid constraint/i.test(msg)
        ) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: {} });
        } else {
          throw firstErr;
        }
      }
      if (this.isDestroyed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.activeStream = stream;
      const chunks: BlobPart[] = [];
      const recorder = new MediaRecorder(stream);
      this.activeRecorder = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        this.activeStream = null;
        this.activeRecorder = null;
        this.isRecording = false;

        if (chunks.length === 0) return;
        this.isTranscribing = true;
        try {
          const rawBlob = new Blob(chunks, {
            type: recorder.mimeType || "audio/webm",
          });
          const rawFile = new File([rawBlob], "recording.webm", {
            type: rawBlob.type,
          });
          const wavFile = await encodeToWav(rawFile);
          const { text } = await transcribeAudioBlob(
            wavFile,
            wavFile.name,
            this.host.getSelectedModel(),
          );
          if (text.trim()) {
            this.host.appendDraftText(targetKey, text);
          }
        } catch (err: any) {
          if (!this.isDestroyed) {
            this.host.onError(
              `Transcription failed: ${err?.message || "Check Speech settings."}`,
            );
          }
        } finally {
          this.isTranscribing = false;
        }
      };

      this.isRecording = true;
      recorder.start();
    } catch (err: any) {
      if (!this.isDestroyed) {
        this.host.onError(
          `Microphone access denied or unavailable: ${err?.message || "Unknown error"}`,
        );
      }
      this.isRecording = false;
    }
  }
}
