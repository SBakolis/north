// Defense in depth for the small excerpts North keeps. Never log entire prompts,
// tool arguments, command lines or tool output, even through this filter.
export function redact(value) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, '[redacted]')
    .replace(/\b(?:https?|postgres(?:ql)?|mongodb(?:\+srv)?|mysql|redis):\/\/[^\s/@]+@/gi, '[redacted]@')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, '[redacted]')
    .replace(/\b(?:password|passphrase|passwd|secret|api[ _-]?key|access[ _-]?token|private[ _-]?key)\b\s+(?:(?:is|to|as)\s+)?[^\r\n]+/gi, '[redacted]')
    .replace(/(?:\b[\w.-]{0,80}(?:password|passwd|secret|api[-_]?key|token|authorization|cookie|credential)s?["']?\s*[:=]\s*|--(?:password|token|api-key)\s+)(?:"[^"\n]*"?|'[^'\n]*'?|[^\s,;]+)/gi, '[redacted]')
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]+|xox[baprs]-[\w-]+|AKIA[A-Z\d]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, '[redacted]')
}

// A short goal is useful for resuming work. Omit multi-line content, code
// blocks and unusually long opaque tokens. captureGoals=false omits it entirely.
export function brief(text) {
  return redact(String(text ?? '').slice(0, 2048)).split(/\r?\n|```/, 1)[0]
    .replace(/[\w+/=-]{36,}/g, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 240)
}
