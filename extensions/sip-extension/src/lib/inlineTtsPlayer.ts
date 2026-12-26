/**
 * [INPUT]: 选区文本、短词标记及本机 Sip TTS / 浏览器 speechSynthesis。
 * [OUTPUT]: 在选区卡片内直接播放、暂停、继续、停止朗读并上报实时进度。不创建额外悬浮窗。
 * [POS]: SelectionPopover 的内联朗读控制器，优先本机 TTS，不可用时无缝回退浏览器朗读。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { speakEnglishWithBestVoice } from "./companionPresentation.ts";
import { sendBgMessage } from "./storage.ts";
import type { VocabSpeakResponse } from "./types.ts";
import { sentences, voice, voiceOptions } from "./voiceClient.ts";

export interface InlineTtsState {
  status: "idle" | "loading" | "playing" | "paused" | "error";
  mode?: "local" | "browser";
  currentIndex: number;
  total: number;
  modelLabel?: string;
  error?: string;
}

const IDLE_STATE: InlineTtsState = { status: "idle", currentIndex: 0, total: 0 };

function looksMostlyEnglish(text: string): boolean {
  const sample = text.slice(0, 600);
  const latin = (sample.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return latin > 0 && latin >= cjk * 2;
}

export function createInlineTtsPlayer(onChange: (state: InlineTtsState) => void) {
  let epoch = 0;
  let state: InlineTtsState = { ...IDLE_STATE };
  let audio: HTMLAudioElement | null = null;
  let objectUrl = "";
  let browserActive = false;

  const emit = (next: InlineTtsState) => {
    state = next;
    onChange(state);
  };

  const cleanupAudio = () => {
    if (audio) {
      try {
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
      } catch {
        // ignore
      }
      audio = null;
    }
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore
      }
      objectUrl = "";
    }
  };

  const stop = () => {
    epoch += 1;
    cleanupAudio();
    if (browserActive) {
      browserActive = false;
      try {
        window.speechSynthesis?.cancel();
      } catch {
        // ignore
      }
    }
    if (state.status !== "idle") {
      emit({ ...IDLE_STATE });
    }
  };

  const speakWithBrowser = (myEpoch: number, text: string, lines: string[]) => {
    const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
      if (myEpoch === epoch) {
        emit({ status: "error", mode: "browser", currentIndex: 0, total: 0, error: "当前浏览器不支持语音朗读" });
      }
      return;
    }
    try {
      synth.cancel();
    } catch {
      // ignore
    }
    browserActive = true;
    const isEn = looksMostlyEnglish(text);
    const total = Math.max(1, lines.length);

    if (isEn && total === 1) {
      emit({ status: "playing", mode: "browser", currentIndex: 1, total: 1 });
      speakEnglishWithBestVoice(text, "us", () => {
        if (myEpoch !== epoch) return;
        browserActive = false;
        emit({ ...IDLE_STATE });
      });
      return;
    }

    const lang = isEn ? "en-US" : "zh-CN";
    let idx = 0;
    const playNext = () => {
      if (myEpoch !== epoch) return;
      if (idx >= lines.length) {
        browserActive = false;
        emit({ ...IDLE_STATE });
        return;
      }
      const line = lines[idx];
      emit({ status: "playing", mode: "browser", currentIndex: idx + 1, total });
      try {
        const u = new SpeechSynthesisUtterance(line);
        u.lang = lang;
        u.rate = isEn ? 0.94 : 1;
        u.onend = () => {
          if (myEpoch !== epoch) return;
          idx += 1;
          playNext();
        };
        u.onerror = () => {
          if (myEpoch !== epoch) return;
          browserActive = false;
          emit({ status: "error", mode: "browser", currentIndex: 0, total: 0, error: "浏览器朗读失败" });
        };
        synth.speak(u);
      } catch {
        if (myEpoch !== epoch) return;
        browserActive = false;
        emit({ status: "error", mode: "browser", currentIndex: 0, total: 0, error: "浏览器朗读不可用" });
      }
    };
    playNext();
  };

  const playShortTerm = async (myEpoch: number, word: string) => {
    emit({ status: "loading", mode: "local", currentIndex: 1, total: 1 });
    try {
      const res = await sendBgMessage<VocabSpeakResponse>({
        type: "SIP_VOCAB_SPEAK",
        word,
        accent: "us",
      });
      if (myEpoch !== epoch) return;
      if (res?.ok && res.dataUrl && typeof Audio !== "undefined") {
        const el = new Audio(res.dataUrl);
        audio = el;
        el.onended = () => {
          if (myEpoch !== epoch) return;
          cleanupAudio();
          emit({ ...IDLE_STATE });
        };
        el.onerror = () => {
          if (myEpoch !== epoch) return;
          cleanupAudio();
          speakWithBrowser(myEpoch, word, [word]);
        };
        emit({ status: "playing", mode: "local", currentIndex: 1, total: 1, modelLabel: "发音" });
        await el.play();
        return;
      }
    } catch {
      // 回退浏览器朗读
    }
    if (myEpoch !== epoch) return;
    speakWithBrowser(myEpoch, word, [word]);
  };

  const playPassage = async (myEpoch: number, text: string) => {
    const lines = sentences(text);
    if (!lines.length) {
      emit({ status: "error", currentIndex: 0, total: 0, error: "没有可朗读的文字" });
      return;
    }
    emit({ status: "loading", mode: "local", currentIndex: 1, total: lines.length });

    let options: { model: string; rate: number; voice: string } | null = null;
    try {
      options = await voiceOptions("tts");
    } catch {
      options = null;
    }
    if (myEpoch !== epoch) return;

    if (!options || typeof Audio === "undefined") {
      speakWithBrowser(myEpoch, text, lines);
      return;
    }

    const modelLabel = options.model === "melo" ? "MeloTTS" : "Kokoro";
    for (let i = 0; i < lines.length; i += 1) {
      if (myEpoch !== epoch) return;
      emit({ status: "loading", mode: "local", currentIndex: i + 1, total: lines.length, modelLabel });
      let wav = "";
      try {
        const reply = await voice<{ wav: string }>("speak", { ...options, text: lines[i] });
        wav = reply.wav;
      } catch {
        if (myEpoch !== epoch) return;
        cleanupAudio();
        if (i === 0) {
          speakWithBrowser(myEpoch, text, lines);
        } else {
          speakWithBrowser(myEpoch, lines.slice(i).join(" "), lines.slice(i));
        }
        return;
      }
      if (myEpoch !== epoch) return;

      const played = await new Promise<boolean>((resolve) => {
        try {
          const bytes = Uint8Array.from(atob(wav), (c) => c.charCodeAt(0));
          cleanupAudio();
          objectUrl = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
          const el = new Audio(objectUrl);
          audio = el;
          el.onended = () => {
            cleanupAudio();
            resolve(true);
          };
          el.onerror = () => {
            cleanupAudio();
            resolve(false);
          };
          emit({ status: "playing", mode: "local", currentIndex: i + 1, total: lines.length, modelLabel });
          void el.play().catch(() => {
            cleanupAudio();
            resolve(false);
          });
        } catch {
          cleanupAudio();
          resolve(false);
        }
      });

      if (myEpoch !== epoch) return;
      if (!played) {
        speakWithBrowser(myEpoch, lines.slice(i).join(" "), lines.slice(i));
        return;
      }
    }

    if (myEpoch === epoch) {
      emit({ ...IDLE_STATE });
    }
  };

  const toggle = (text: string, isShortTerm: boolean) => {
    const clean = text.trim();
    if (!clean) return;
    if (state.status === "loading" || state.status === "playing" || state.status === "paused") {
      stop();
      return;
    }
    const myEpoch = ++epoch;
    if (isShortTerm) {
      void playShortTerm(myEpoch, clean);
    } else {
      void playPassage(myEpoch, clean);
    }
  };

  const pauseOrResume = () => {
    if (state.status === "playing") {
      if (audio) {
        try {
          audio.pause();
        } catch {
          // ignore
        }
      } else if (browserActive) {
        try {
          window.speechSynthesis?.pause();
        } catch {
          // ignore
        }
      }
      emit({ ...state, status: "paused" });
      return;
    }
    if (state.status === "paused") {
      if (audio) {
        void audio.play().catch(() => {});
      } else if (browserActive) {
        try {
          window.speechSynthesis?.resume();
        } catch {
          // ignore
        }
      }
      emit({ ...state, status: "playing" });
    }
  };

  return {
    toggle,
    pauseOrResume,
    stop,
    getState: () => state,
  };
}
