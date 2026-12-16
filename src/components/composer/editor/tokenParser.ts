import type { TokenCatalog, TokenIconName, TokenPayload } from "./types";

export type DraftSegment =
  | { type: "text"; text: string }
  | { type: "token"; payload: TokenPayload };

/** Built-in slash actions are commands, not inline skill tokens. */
export const BUILT_IN_SLASH_COMMANDS = new Set<string>([
  "agent",
  "chat",
  "plan",
  "compact",
  "attach",
  "clear",
  "settings",
  "review",
  "undo",
  "skills",
]);

const INLINE_TOKEN_RE = /(^|\s)(\/[a-zA-Z0-9][a-zA-Z0-9._:-]*|@[a-zA-Z0-9_./\\:-]+)/g;

export function resolveMentionIcon(
  rawToken: string,
  catalog?: TokenCatalog
): TokenIconName {
  const lower = rawToken.toLowerCase();
  const known = catalog?.mentionIcons.get(lower);
  if (known) return known;
  if (lower === "@folder" || lower.endsWith("/")) return "folder";
  if (lower === "@diff") return "diff";
  if (lower === "@symbol") return "symbol";
  if (lower === "@file") return "file";
  if (rawToken.includes("/") || rawToken.includes("\\") || /\.[a-z0-9]+$/i.test(rawToken)) {
    return "file";
  }
  return "file";
}

function isBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

export interface ParseInlineTokensOptions {
  catalog?: TokenCatalog;
  /** Canonical caret offset when editing live; active trigger queries around this offset stay plain text. */
  activeCaret?: number | null;
  /** When true, do not tokenize a token currently being typed at `activeCaret`. */
  preserveActiveQuery?: boolean;
}

/**
 * Splits a canonical prompt string into plain text and inline token segments.
 * Guarantees round-trip fidelity: concatenating every segment's text/canonical
 * string reproduces the exact input `text`.
 */
export function parseInlineTokens(
  text: string,
  options: ParseInlineTokensOptions = {}
): DraftSegment[] {
  if (text.length === 0) return [];
  const { catalog, activeCaret = null, preserveActiveQuery = false } = options;

  const segments: DraftSegment[] = [];
  let cursor = 0;

  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    const leading = match[1] ?? "";
    const raw = match[2] ?? "";
    const tokenStart = match.index + leading.length;
    const tokenEnd = tokenStart + raw.length;
    const nextChar = text[tokenEnd];

    // Must terminate at whitespace or end-of-string (avoids matching `/usr/local/bin` partially).
    if (!isBoundaryChar(nextChar)) {
      continue;
    }

    // Never tokenize while the user's caret is actively editing this trigger query.
    if (
      preserveActiveQuery &&
      activeCaret !== null &&
      activeCaret >= tokenStart &&
      activeCaret <= tokenEnd
    ) {
      continue;
    }

    let payload: TokenPayload | null = null;
    if (raw.startsWith("/")) {
      const name = raw.slice(1);
      const nameLower = name.toLowerCase();
      if (!BUILT_IN_SLASH_COMMANDS.has(nameLower)) {
        const isKnownSkill = catalog?.skillNames.has(nameLower) ?? false;
        const precededByWhitespace = leading.length > 0;
        const followedByWhitespace = nextChar !== undefined && /\s/.test(nextChar);
        // Bare `/foo` at start-of-draft with no trailing whitespace stays plain text
        // while typing so slash command filtering/Enter stays unbroken; mid-prompt
        // `/swarm` or completed `/swarm ` becomes an inline skill token.
        const shouldTokenizeSkill =
          (isKnownSkill && (precededByWhitespace || followedByWhitespace)) ||
          (precededByWhitespace && (followedByWhitespace || !preserveActiveQuery));
        if (shouldTokenizeSkill) {
          payload = {
            kind: "skill",
            id: `skill:${nameLower}`,
            label: raw,
            canonical: raw,
            icon: "skill",
          };
        }
      }
    } else if (raw.startsWith("@") && raw.length > 1) {
      const lower = raw.toLowerCase();
      const followedByWhitespace = nextChar !== undefined && /\s/.test(nextChar);
      const isKnownMention = catalog?.mentionIcons.has(lower) ?? false;
      const looksLikePath =
        raw.includes("/") || raw.includes("\\") || /\.[a-z0-9]+$/i.test(raw);
      const shouldTokenizeMention =
        followedByWhitespace ||
        (!preserveActiveQuery && (isKnownMention || looksLikePath || leading.length > 0));
      if (shouldTokenizeMention) {
        const icon = resolveMentionIcon(raw, catalog);
        payload = {
          kind:
            lower === "@file" ||
            lower === "@folder" ||
            lower === "@diff" ||
            lower === "@symbol"
              ? "context"
              : "mention",
          id: `mention:${lower}`,
          label: raw,
          canonical: raw,
          icon,
        };
      }
    }

    if (!payload) continue;

    if (tokenStart > cursor) {
      segments.push({ type: "text", text: text.slice(cursor, tokenStart) });
    }
    segments.push({ type: "token", payload });
    cursor = tokenEnd;
  }

  if (cursor < text.length) {
    segments.push({ type: "text", text: text.slice(cursor) });
  }

  return segments;
}

export function segmentsToCanonicalText(segments: readonly DraftSegment[]): string {
  let out = "";
  for (const segment of segments) {
    out += segment.type === "text" ? segment.text : segment.payload.canonical;
  }
  return out;
}
