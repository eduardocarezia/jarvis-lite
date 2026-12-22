// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

/// Clean raw ASR output and suppress common Whisper silence hallucinations.
pub fn clean_transcript(raw: &str, is_whisper: bool) -> String {
    let mut s = raw.trim().to_string();
    if s.is_empty() {
        return String::new();
    }

    // Remove bracketed/parenthesized non-speech tags models occasionally emit
    for noise in [
        "[BLANK_AUDIO]",
        "[SILENCE]",
        "[SILÊNCIO]",
        "[MÚSICA]",
        "[Música]",
        "[Music]",
        "[MUSIC]",
        "(música)",
        "(Música)",
        "(silêncio)",
        "[risos]",
        "[aplausos]",
        "♪",
    ] {
        s = s.replace(noise, " ");
    }

    let mut collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = collapsed.to_lowercase();

    const HALLUCINATIONS: &[&str] = &[
        "legendas pela comunidade amara.org",
        "legendas pela comunidade",
        "obrigado por assistir",
        "obrigado por assistir!",
        "obrigada por assistir",
        "obrigada por assistir!",
        "inscreva-se no canal",
        "curta e compartilhe",
        "thank you for watching",
        "thanks for watching",
        "thank you for watching.",
        "thanks for watching.",
        "subtitles by the amara.org community",
        "you",
        ".",
        "...",
    ];
    if HALLUCINATIONS.contains(&lower.as_str()) {
        return String::new();
    }

    if is_whisper {
        // Strip repeated Whisper pause hallucination ("Obrigado. Obrigado.")
        if matches!(
            lower.as_str(),
            "obrigado." | "obrigado. obrigado." | "obrigada." | "obrigada. obrigada."
        ) {
            return String::new();
        }
        for trailing in [" Obrigado. Obrigado.", " Obrigada. Obrigada."] {
            if collapsed.ends_with(trailing) {
                collapsed.truncate(collapsed.len() - trailing.len());
                collapsed = collapsed.trim().to_string();
            }
        }
    }

    collapsed
}

/// Join previously committed text with a newly finalized chunk, adding a space only when needed.
pub fn format_chunk_for_paste(already_committed: &str, new_chunk: &str) -> String {
    let clean = new_chunk.trim();
    if clean.is_empty() {
        return String::new();
    }
    if already_committed.is_empty() {
        return clean.to_string();
    }
    let starts_with_punct = clean
        .chars()
        .next()
        .map(|c| matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | ')' | ']' | '}'))
        .unwrap_or(false);
    if starts_with_punct {
        clean.to_string()
    } else {
        format!(" {clean}")
    }
}

/// Build an effective Whisper initial prompt combining the user's custom dictionary
/// with the tail of recently committed text so capitalization & continuity stay natural.
pub fn build_context_prompt(custom_vocab: &str, committed_so_far: &str) -> Option<String> {
    let vocab = custom_vocab.trim();
    let tail: String = committed_so_far
        .chars()
        .rev()
        .take(180)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    let tail = tail.trim();

    match (vocab.is_empty(), tail.is_empty()) {
        (true, true) => None,
        (false, true) => Some(vocab.to_string()),
        (true, false) => Some(tail.to_string()),
        (false, false) => Some(format!("{vocab}. {tail}")),
    }
}

/// Compute LocalAgreement-2 stable word prefix between two consecutive hypotheses.
/// Returns `(stable_prefix, unstable_tail)`.
pub fn local_agreement_split(prev_hyp: &str, curr_hyp: &str) -> (String, String) {
    let prev_words: Vec<&str> = prev_hyp.split_whitespace().collect();
    let curr_words: Vec<&str> = curr_hyp.split_whitespace().collect();
    if prev_words.is_empty() || curr_words.is_empty() {
        return (String::new(), curr_hyp.trim().to_string());
    }

    let mut agree = 0usize;
    for (a, b) in prev_words.iter().zip(curr_words.iter()) {
        if normalize_word(a) == normalize_word(b) {
            agree += 1;
        } else {
            break;
        }
    }

    // Keep at least the last 2 words in the live window so inflection/punctuation can settle
    let safe_commit = agree.saturating_sub(2);
    if safe_commit == 0 {
        return (String::new(), curr_words.join(" "));
    }

    (
        curr_words[..safe_commit].join(" "),
        curr_words[safe_commit..].join(" "),
    )
}

fn normalize_word(w: &str) -> String {
    w.trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_whisper_hallucinations() {
        assert_eq!(clean_transcript("  [BLANK_AUDIO]  ", true), "");
        assert_eq!(clean_transcript("Obrigado por assistir!", true), "");
        assert_eq!(clean_transcript("Legendas pela comunidade Amara.org", true), "");
        assert_eq!(clean_transcript("Fala aí! Obrigado. Obrigado.", true), "Fala aí!");
        assert_eq!(clean_transcript("Obrigado. Obrigado.", true), "");
        assert_eq!(clean_transcript("  Olá   Jarvis [Música] tudo bem? ", false), "Olá Jarvis tudo bem?");
    }

    #[test]
    fn formats_paste_spacing() {
        assert_eq!(format_chunk_for_paste("", "Olá mundo"), "Olá mundo");
        assert_eq!(format_chunk_for_paste("Olá mundo", "como vai?"), " como vai?");
        assert_eq!(format_chunk_for_paste("Olá mundo", ", tudo bem?"), ", tudo bem?");
    }

    #[test]
    fn local_agreement_splits_stable_prefix() {
        let (stable, tail) = local_agreement_split(
            "Eu quero criar uma feature nova no Jarvis",
            "Eu quero criar uma feature nova no Jarvis Lite agora",
        );
        // 8 matching words minus 2-word stability margin = 6 committed words
        assert_eq!(stable, "Eu quero criar uma feature nova");
        assert_eq!(tail, "no Jarvis Lite agora");
    }

    #[test]
    fn builds_context_prompt() {
        assert_eq!(build_context_prompt("", ""), None);
        assert_eq!(
            build_context_prompt("Jarvis, Tauri", "Olá pessoal"),
            Some("Jarvis, Tauri. Olá pessoal".to_string())
        );
    }
}
