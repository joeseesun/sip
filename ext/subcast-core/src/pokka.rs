//! [INPUT]: local_tts 核验固定版本的数据包。pokka-core 提供分词和 CPU 推理。
//! [OUTPUT]: synthesize 合并同语种短句并抑制尾音重复，返回 24 kHz 单声道 WAV。卸载时清除缓存。
//! [POS]: 桌面与已配对扩展共享一份模型。播放器负责变速。
//! [PROTOCOL]: Update this header on change, then check AGENTS.md
use crate::cloud;
use anyhow::{Error, Result, ensure};
use parking_lot::Mutex;
use pokka_core::{
    GenParams, PokkaFrontend, PokkaModel, SilenceStopMonitor, apply_edge_fade,
    default_chunk_max_steps, short_chunk_silence_samples, trim_chunk_silence,
};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const IDLE: Duration = Duration::from_secs(90);
static ENGINE: Mutex<Option<Engine>> = Mutex::new(None);

struct Engine {
    dir: PathBuf,
    model: PokkaModel,
    frontend: PokkaFrontend,
    used: Instant,
}

pub(super) fn unload(dir: &Path) {
    let mut guard = ENGINE.lock();
    if guard.as_ref().is_some_and(|e| e.dir == dir) {
        *guard = None;
    }
}

fn language(text: &str) -> &'static str {
    if text.chars().any(|c| matches!(c, 'ぁ'..='ヿ')) {
        return "ja";
    }
    if text.chars().any(|c| matches!(c, '一'..='鿿' | '㐀'..='䶿')) {
        return "zh";
    }
    pokka_core::frontend::detect_language(text)
}

// 只在语种切换时分开，短句交给官方分词器合并。
fn passages(text: &str) -> Vec<(&'static str, String)> {
    let mut groups: Vec<(&str, String)> = Vec::new();
    for sentence in text.split_inclusive(['。', '！', '？', '\n']) {
        if !sentence.chars().any(char::is_alphanumeric) {
            continue;
        }
        let lang = language(sentence);
        if let Some((_, current)) = groups.last_mut().filter(|(previous, _)| *previous == lang) {
            current.push_str(sentence);
        } else {
            groups.push((lang, sentence.to_owned()));
        }
    }
    groups
}

// 中文短句含逗号时保留自然停顿。停顿超过一秒才丢弃重复尾音。
fn silence_limit(chunk: &str, lang: &str, tokens: usize, sample_rate: usize) -> Option<usize> {
    short_chunk_silence_samples(chunk, tokens).or_else(|| {
        let body = chunk.trim().trim_end_matches(['。', '！', '？']);
        (lang == "zh"
            && body.chars().count() <= 16
            && !body.contains(['。', '！', '？', '…', '\n']))
        .then_some(sample_rate)
    })
}

impl Engine {
    fn load(dir: PathBuf) -> Result<Self> {
        let root = dir.join("pokka-mini-web");
        let frontend = PokkaFrontend::from_bundle_dir(&root).map_err(Error::msg)?;
        let model = PokkaModel::from_dir(&root, true).map_err(Error::msg)?;
        Ok(Self {
            dir,
            model,
            frontend,
            used: Instant::now(),
        })
    }

    fn speak(&self, voice: &str, text: &str) -> Result<Vec<u8>> {
        let mut audio = Vec::new();
        let defaults = &self.model.config.defaults;
        for (lang, paragraph) in passages(text) {
            let preset = match voice {
                "zh" | "en-us-f" | "en-us-m" | "en-gb-f" => voice,
                _ if lang == "en" => "en-us-f",
                _ => "zh",
            };
            let (frames, latents) = self.model.resolve_voice(preset, None).map_err(Error::msg)?;
            let variety = (lang == "en").then_some(if preset == "en-gb-f" {
                "en-GB"
            } else {
                "en-US"
            });
            for (chunk, _) in self.frontend.split_text_for_tts(
                &paragraph,
                lang,
                variety,
                pokka_core::chunking::default_max_tokens(lang),
            ) {
                let ids = self.frontend.encode(lang, &chunk, variety);
                if ids.len() <= 1 + usize::from(variety.is_some()) {
                    continue;
                }
                let params = GenParams {
                    max_steps: default_chunk_max_steps(ids.len()),
                    temp: defaults.temp,
                    eos_threshold: defaults.eos_threshold,
                    steps_after_eos: defaults.steps_after_eos,
                    min_steps_before_eos: defaults.min_steps_before_eos,
                    ..Default::default()
                };
                let (pcm, stats) = self
                    .model
                    .synthesize_tokens(&ids, latents, frames, &params, None);
                let stop = silence_limit(&chunk, lang, ids.len(), defaults.sample_rate as usize)
                    .and_then(|n| SilenceStopMonitor::new(n).check(&pcm));
                ensure!(
                    stop.is_some() || stats.steps < params.max_steps,
                    "Pokka Mini 朗读未完成，请缩短句子"
                );
                let mut clip = trim_chunk_silence(&pcm[..stop.unwrap_or(pcm.len())]);
                ensure!(
                    !clip.is_empty() && clip.iter().all(|x| x.is_finite()),
                    "Pokka Mini 音频无效"
                );
                apply_edge_fade(&mut clip, 120);
                if !audio.is_empty() {
                    audio.resize(audio.len() + 2400, 0.0);
                }
                audio.extend(clip);
            }
        }
        ensure!(!audio.is_empty(), "没有可朗读的文字");
        Ok(cloud::wav_bytes(&audio, defaults.sample_rate as u32))
    }
}

pub(super) async fn synthesize(dir: PathBuf, voice: &str, text: &str) -> Result<Vec<u8>> {
    ensure!(
        (1..=4096).contains(&text.trim().chars().count()),
        "请按段落朗读"
    );
    let (voice, text) = (voice.to_owned(), text.to_owned());
    tokio::task::spawn_blocking(move || {
        let mut guard = ENGINE.lock();
        if guard.as_ref().is_none_or(|e| e.dir != dir) {
            let engine = Engine::load(dir)?;
            if guard.is_none() {
                tokio::spawn(async {
                    loop {
                        tokio::time::sleep(IDLE).await;
                        let Some(mut guard) = ENGINE.try_lock() else {
                            continue;
                        };
                        if guard.as_ref().is_none_or(|e| e.used.elapsed() >= IDLE) {
                            *guard = None;
                            break;
                        }
                    }
                });
            }
            *guard = Some(engine);
        }
        let engine = guard.as_mut().unwrap();
        let result = engine.speak(&voice, &text);
        engine.used = Instant::now();
        result
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn group_short_sentences_until_language_changes() {
        let runs = passages("雨停了。天晴了！Let’s read together.");
        assert_eq!(
            runs,
            vec![
                ("zh", "雨停了。天晴了！".into()),
                ("en", "Let’s read together.".into())
            ]
        );
        assert_eq!(
            silence_limit("清晨，图书馆刚刚开门。", "zh", 28, 24000),
            Some(24000)
        );
        assert_eq!(silence_limit("雨停了。天晴了！", "zh", 22, 24000), None);
    }
}
