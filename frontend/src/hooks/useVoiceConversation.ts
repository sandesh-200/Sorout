import { useState, useEffect, useRef, useCallback } from "react";

interface UseVoiceConversationProps {
  onTranscriptFinalized: (transcript: string) => void;
  isAiSpeaking: boolean;
  isProcessing: boolean;
  ttsApiEndpoint?: string;
}

// Pick the best mimeType the browser supports, preferring opus for quality
const getSupportedMimeType = (): string => {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  for (const type of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return "";
};

// Minimum thresholds to avoid sending noise bursts or silent toggles to Whisper
const MIN_SPEECH_DURATION_MS = 800;
const MIN_BLOB_SIZE_BYTES = 2000;
const SPEECH_RMS_THRESHOLD = 0.02;       // Time-domain RMS threshold (0.0 - 1.0)
const MIN_SPEECH_FRAMES = 6;             // ~100ms of sustained speech to ignore mouse-click spikes
const SILENCE_DURATION_THRESHOLD = 3500; // 3.5s of silence so candidates can pause to think

export function useVoiceConversation({
  onTranscriptFinalized,
  isAiSpeaking,
  isProcessing,
  ttsApiEndpoint = `${import.meta.env.VITE_API_URL || "http://localhost:8000/api"}/tts`,
}: UseVoiceConversationProps) {
  const [isListening, setIsListening] = useState(false);
  const [transcript, setTranscript] = useState(""); 
  const [isSupported, setIsSupported] = useState(true);
  const [networkError, setNetworkError] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const isRecordingRef = useRef(false);
  const recordingStartTimeRef = useRef<number>(0);
  const hasSpokenRef = useRef(false);
  const shouldProcessOnStopRef = useRef(false);

  const currentAudioRef = useRef<HTMLAudioElement | null>(null);
  const currentObjectUrlRef = useRef<string | null>(null);

  const isAiSpeakingRef = useRef(isAiSpeaking);
  const isProcessingRef = useRef(isProcessing);
  const onTranscriptFinalizedRef = useRef(onTranscriptFinalized);

  const STT_ENDPOINT = `${import.meta.env.VITE_API_URL || "http://localhost:8000/api"}/stt`;

  useEffect(() => {
    onTranscriptFinalizedRef.current = onTranscriptFinalized;
  }, [onTranscriptFinalized]);

  useEffect(() => {
    isAiSpeakingRef.current = isAiSpeaking;
  }, [isAiSpeaking]);

  useEffect(() => {
    isProcessingRef.current = isProcessing;
  }, [isProcessing]);

  const stopAudio = useCallback(() => {
    if (currentAudioRef.current) {
      currentAudioRef.current.pause();
      currentAudioRef.current.ontimeupdate = null;
      currentAudioRef.current.onended = null;
      currentAudioRef.current.onerror = null;
      currentAudioRef.current = null;
    }
    if (currentObjectUrlRef.current) {
      URL.revokeObjectURL(currentObjectUrlRef.current);
      currentObjectUrlRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }, []);

  const cleanupRecording = useCallback((discard = true) => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (discard) {
      shouldProcessOnStopRef.current = false;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      audioContextRef.current.close().catch(console.error);
      audioContextRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    isRecordingRef.current = false;
    setIsListening(false);
  }, []);

  const stopListening = useCallback(() => {
    // Manual stop (e.g. clicking Mic Off to type) discards any buffered audio instead of submitting
    cleanupRecording(true);
  }, [cleanupRecording]);

  useEffect(() => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setIsSupported(false);
    }
    return () => {
      cleanupRecording();
      stopAudio();
    };
  }, [cleanupRecording, stopAudio]);

  const processAudioBlob = useCallback(async (audioBlob: Blob, durationMs: number) => {
    // Reject blobs that are too short or too small to be real speech
    if (audioBlob.size < MIN_BLOB_SIZE_BYTES || durationMs < MIN_SPEECH_DURATION_MS) {
      console.warn("[Voice] Audio too short or too small, skipping STT", {
        size: audioBlob.size,
        durationMs,
      });
      return;
    }

    try {
      // Derive the right file extension from the actual mimeType
      const mime = audioBlob.type || "audio/webm";
      const ext = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "mp4" : "webm";
      const formData = new FormData();
      formData.append("file", audioBlob, `audio.${ext}`);

      const response = await fetch(STT_ENDPOINT, {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        throw new Error(`STT API failed with status ${response.status}`);
      }

      const data = await response.json();
      if (data.transcript && data.transcript.trim() !== "") {
        setNetworkError(false); // clear any previous error on success
        onTranscriptFinalizedRef.current(data.transcript.trim());
      }
    } catch (error) {
      console.error("[Voice] Failed to process audio for STT:", error);
      setNetworkError(true);
    }
  }, [STT_ENDPOINT]);

  const startListening = useCallback(async () => {
    stopAudio();
    cleanupRecording(true);
    isAiSpeakingRef.current = false;
    setNetworkError(false);
    setTranscript(""); 

    if (isProcessingRef.current) return;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      // Pick the best codec the browser supports
      const mimeType = getSupportedMimeType();
      const recorderOptions = mimeType ? { mimeType } : {};
      const mediaRecorder = new MediaRecorder(stream, recorderOptions);
      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = () => {
        const durationMs = Date.now() - recordingStartTimeRef.current;
        if (shouldProcessOnStopRef.current && hasSpokenRef.current && audioChunksRef.current.length > 0) {
          const actualMime = mimeType || "audio/webm";
          const audioBlob = new Blob(audioChunksRef.current, { type: actualMime });
          processAudioBlob(audioBlob, durationMs);
        }
        shouldProcessOnStopRef.current = false;
        hasSpokenRef.current = false;
      };

      const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audioContext = new AudioContextClass();
      audioContextRef.current = audioContext;
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.2;
      source.connect(analyser);

      const bufferLength = analyser.fftSize;
      const dataArray = new Uint8Array(bufferLength);

      hasSpokenRef.current = false;
      shouldProcessOnStopRef.current = true;
      let consecutiveSpeechFrames = 0;
      let silenceStart: number | null = null;

      const checkSilence = () => {
        if (!isRecordingRef.current) return;

        analyser.getByteTimeDomainData(dataArray);
        let sumSquares = 0;
        for (let i = 0; i < bufferLength; i++) {
          const normalized = (dataArray[i] - 128) / 128;
          sumSquares += normalized * normalized;
        }
        const rms = Math.sqrt(sumSquares / bufferLength);

        if (rms > SPEECH_RMS_THRESHOLD) {
          consecutiveSpeechFrames += 1;
          if (!hasSpokenRef.current && consecutiveSpeechFrames >= MIN_SPEECH_FRAMES) {
            hasSpokenRef.current = true;
            setTranscript("Listening...");
          }
          silenceStart = null; // reset silence timer while speaking
        } else {
          consecutiveSpeechFrames = 0;
          if (hasSpokenRef.current) {
            if (silenceStart === null) {
              silenceStart = Date.now();
            } else if (Date.now() - silenceStart > SILENCE_DURATION_THRESHOLD) {
              // Auto-stop after sustained silence: process the recorded speech
              cleanupRecording(false);
              return;
            }
          }
        }

        requestAnimationFrame(checkSilence);
      };

      mediaRecorder.start(250); // record in 250ms chunks
      recordingStartTimeRef.current = Date.now();
      isRecordingRef.current = true;
      setIsListening(true);
      checkSilence();

    } catch (error) {
      console.error("[Voice] Failed to start media recorder:", error);
      // Only mark as unsupported if the MediaDevices API itself is absent
      // (not for permission denials — those should degrade to text input)
      shouldProcessOnStopRef.current = false;
      setIsListening(false);
      isRecordingRef.current = false;
    }
  }, [cleanupRecording, stopAudio, processAudioBlob]);

  const pickFemaleVoice = (voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | undefined => {
    const englishVoices = voices.filter((v) => v.lang.toLowerCase().startsWith("en"));
    const pool = englishVoices.length > 0 ? englishVoices : voices;

    const femaleKeywords = [
      "jenny",
      "aria",
      "zira",
      "google us english",
      "google uk english female",
      "samantha",
      "victoria",
      "karen",
      "hazel",
      "susan",
      "libby",
      "sonia",
      "female",
      "woman",
    ];

    for (const keyword of femaleKeywords) {
      const match = pool.find((v) => v.name.toLowerCase().includes(keyword));
      if (match) return match;
    }

    return pool.find((v) => !v.name.toLowerCase().includes("david") && !v.name.toLowerCase().includes("mark") && !v.name.toLowerCase().includes("male"));
  };

  const speakWithBrowserFallback = useCallback(
    (
      text: string,
      onEnd?: () => void,
      onProgress?: (progressFraction: number) => void
    ) => {
      if (typeof window === "undefined" || !("speechSynthesis" in window)) {
        isAiSpeakingRef.current = false;
        if (onProgress) onProgress(1);
        if (onEnd) onEnd();
        return;
      }

      window.speechSynthesis.cancel();

      const startSpeaking = (voices: SpeechSynthesisVoice[]) => {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = "en-US";
        utterance.rate = 1.0;

        const femaleVoice = pickFemaleVoice(voices);
        if (femaleVoice) {
          utterance.voice = femaleVoice;
        } else {
          utterance.pitch = 1.1;
        }

        utterance.onboundary = (event) => {
          if (onProgress && text.length > 0) {
            onProgress(Math.min((event.charIndex + (event.charLength || 1)) / text.length, 1));
          }
        };

        const finish = () => {
          if (onProgress) onProgress(1);
          isAiSpeakingRef.current = false;
          if (onEnd) onEnd();
        };

        utterance.onend = finish;
        utterance.onerror = finish;
        window.speechSynthesis.speak(utterance);
      };

      const voices = window.speechSynthesis.getVoices();
      if (voices.length > 0) {
        startSpeaking(voices);
      } else {
        let spoken = false;
        const handleVoicesChanged = () => {
          if (spoken) return;
          spoken = true;
          window.speechSynthesis.removeEventListener("voiceschanged", handleVoicesChanged);
          startSpeaking(window.speechSynthesis.getVoices());
        };
        window.speechSynthesis.addEventListener("voiceschanged", handleVoicesChanged);
        setTimeout(() => {
          if (!spoken) {
            spoken = true;
            window.speechSynthesis.removeEventListener("voiceschanged", handleVoicesChanged);
            startSpeaking(window.speechSynthesis.getVoices());
          }
        }, 250);
      }
    },
    []
  );

  const speakText = useCallback(
    async (
      text: string,
      onEnd?: () => void,
      onProgress?: (progressFraction: number) => void
    ) => {
      stopListening();
      stopAudio();

      if (!text || text.trim() === "") {
        if (onProgress) onProgress(1);
        if (onEnd) onEnd();
        return;
      }

      isAiSpeakingRef.current = true;

      try {
        const response = await fetch(ttsApiEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        });

        if (!response.ok) {
          throw new Error(`TTS API failed with status ${response.status}`);
        }

        const audioBlob = await response.blob();
        if (audioBlob.size === 0) {
          throw new Error("TTS API returned empty audio");
        }

        const audioUrl = URL.createObjectURL(audioBlob);
        currentObjectUrlRef.current = audioUrl;

        const audio = new Audio(audioUrl);
        currentAudioRef.current = audio;

        audio.ontimeupdate = () => {
          if (audio.duration && onProgress) {
            const progress = Math.min(audio.currentTime / audio.duration, 1);
            onProgress(progress);
          }
        };

        const handleAudioPlaybackEnd = () => {
          if (onProgress) onProgress(1);
          stopAudio();
          isAiSpeakingRef.current = false;
          if (onEnd) onEnd();
        };

        audio.onended = handleAudioPlaybackEnd;
        audio.onerror = (e) => {
          console.error("[Voice] Audio playback error:", e);
          handleAudioPlaybackEnd();
        };

        await audio.play();
      } catch (error) {
        console.warn("[Voice] Backend TTS failed or blocked, falling back to browser speechSynthesis:", error);
        stopAudio();
        speakWithBrowserFallback(text, onEnd, onProgress);
      }
    },
    [stopListening, stopAudio, ttsApiEndpoint, speakWithBrowserFallback]
  );

  return {
    isListening,
    transcript,
    isSupported,
    networkError,
    startListening,
    stopListening,
    speakText,
  };
}