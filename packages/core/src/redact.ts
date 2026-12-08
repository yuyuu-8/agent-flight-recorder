/**
 * Pattern-based masking for exports. It catches common secret formats and
 * personal identifiers; it cannot know that an arbitrary string is sensitive,
 * so an export still needs a read-through before it is shared.
 */

const RULES: { pattern: RegExp; replace: string }[] = [
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replace: '[private key removed]' },
  // Provider key formats: Anthropic and OpenAI, GitHub, AWS, Slack, Google, Stripe, npm.
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/g, replace: '[secret removed]' },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, replace: '[secret removed]' },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replace: '[secret removed]' },
  { pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replace: '[secret removed]' },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: '[secret removed]' },
  { pattern: /\bAIza[A-Za-z0-9_-]{30,}/g, replace: '[secret removed]' },
  { pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, replace: '[secret removed]' },
  { pattern: /\bnpm_[A-Za-z0-9]{30,}/g, replace: '[secret removed]' },
  // JSON Web Tokens.
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: '[token removed]' },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, replace: '$1 [token removed]' },
  // Credentials inside URLs: scheme://user:password@host
  { pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, replace: '$1:[removed]@' },
  // A quoted value assigned to a key that names a secret: "apiKey": "…", token = '…'.
  {
    pattern: /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token(?!s)|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(["'])([^"'\n]{6,})\2/gi,
    replace: '$1$2[removed]$2',
  },
  // The same unquoted, in the tight KEY=value form of env files and command lines.
  // Looser forms ("token = parse(x)", "token: string") are ordinary code and are left alone.
  {
    pattern: /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token(?!s)|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]*=)([^\s"',;&=]{6,})/gi,
    replace: '$1[removed]',
  },
  { pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replace: '[email removed]' },
];

export interface RedactOptions {
  /** The user's home directory; its path is replaced with "~" so the account name does not leak. */
  home?: string;
}

export function redact(text: string, opts: RedactOptions = {}): string {
  let out = text;
  if (opts.home && opts.home.length > 1) {
    out = out.replaceAll(opts.home, '~');
    // Claude Code names project folders after the path with slashes turned into dashes.
    out = out.replaceAll(opts.home.replaceAll('/', '-'), '-~');
  }
  // Any other account's home folder, and paths cut off mid-name in a preview.
  out = out.replace(/\/(?:Users|home)\/[^/\s"'…]+/g, '~');
  for (const rule of RULES) out = out.replace(rule.pattern, rule.replace);
  return out;
}
