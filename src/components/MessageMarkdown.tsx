//! Markdown bodies for ASSISTANT messages (ADD-01, review spec
//! 05-ADD-FOR-2.0.0.md §3.1 + hardening policy 02-SECURITY-FRONTEND-IPC.md
//! §4.2, Stage 13 UI-PR 4). User messages stay plain escaped text in
//! ConversationView — only model-authored bodies are markdown-interpreted.
//!
//! Security posture (§4.2):
//!   1. `react-markdown` + `remark-gfm` emit React elements — no `rehype-raw`,
//!      no `dangerouslySetInnerHTML`. Raw HTML renders as visible text.
//!   2. Links NEVER render as `<a href>` navigation sinks:
//!      - Safe `https?://` links render as a clean inline `<button>` that calls
//!        backend `open_external_url` (which re-validates scheme/absoluteness/
//!        userinfo/length at the sink), with destination URL in a monochrome
//!        `<Tooltip>` and a subtle Copy-link icon button.
//!      - `file://` and workspace-relative paths render as clickable monochrome
//!        `.nex-md-file-chip` buttons triggering `onOpenFile?.(path)`.
//!      - Non-http(s) schemes (`javascript:`, `data:`, etc.) render inert with
//!        their raw destination visibly exposed + copy-only affordance.
//!   3. Images are app-source-only (`blob:` / `asset:`); remote & `data:` strip
//!      to alt text.
//!   4. Fenced code stays a plain text child of `<pre><code>` capped at
//!      `FENCE_RENDER_CAP` (32,768 chars), with a header bar showing language
//!      and a `Copy` button.

import { isValidElement, memo, useEffect, useRef, useState } from "react";
import type {
  AnchorHTMLAttributes,
  HTMLAttributes,
  ImgHTMLAttributes,
  ReactNode,
} from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import type { Components, ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";

import { useStrings } from "../lib/useLocale";
import { openExternalUrl } from "../lib/tauri";
import { CheckIcon, CopyIcon, FileTextIcon } from "./icons";
import Tooltip from "./Tooltip";

/** Render cap for one fenced block — the backend's persisted-text bound
 *  (`application/agent/persistence.rs:69`, 02-SECURITY §4.2 req 4). */
const FENCE_RENDER_CAP = 32_768;

const KNOWN_FILE_EXT =
  /\.(?:tsx?|jsx?|mjs|cjs|rs|css|scss|html?|json|toml|md|mdx|ya?ml|sql|sh|ps1|py|go|java|kt|c|cc|cpp|h|hpp|txt|lock|svg|xml|ini|env|gitignore|dockerfile)$/i;

const WORKSPACE_PATH_PATTERN =
  /^(?:[A-Za-z0-9._@-]+(?:\/|\\))+[A-Za-z0-9._@-]+(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?$|^[A-Za-z0-9_-]+\.[A-Za-z0-9]+(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?$/;

const UNSAFE_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function isSafeHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/** Recognize a workspace-relative file path (or bare filename with a known
 *  source/config extension, optionally with `#L10` / `#L10-L20` / `:10`). */
export function extractWorkspaceFilePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240) return null;
  if (/\s/.test(trimmed)) return null;
  if (trimmed.startsWith("-")) return null;
  if (UNSAFE_SCHEME.test(trimmed)) return null;
  if (!WORKSPACE_PATH_PATTERN.test(trimmed)) return null;
  const withoutAnchor = trimmed.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, "");
  if (!KNOWN_FILE_EXT.test(withoutAnchor)) return null;
  return trimmed;
}

/** Recognize `file://` or workspace-relative file link destinations without
 *  ever exposing a DOM navigation sink. */
function extractFileLinkPath(target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    const stripped = trimmed.replace(/^file:\/\/\/?/i, "");
    try {
      const decoded = decodeURIComponent(stripped);
      return decoded.length > 0 ? decoded : null;
    } catch {
      return stripped.length > 0 ? stripped : null;
    }
  }
  return extractWorkspaceFilePath(trimmed);
}

/** The only image sources that survive: app-generated attachment URLs. */
function isAppImageSource(value: string): boolean {
  return value.startsWith("blob:") || value.startsWith("asset:");
}

/** Flatten React children to their text content. */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean")
    return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) {
    return textOf((node.props as { children?: ReactNode }).children);
  }
  return "";
}

/** Extract the fenced language name from react-markdown's child `<code className="language-...">`. */
function extractFenceLanguage(node: ReactNode): string | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const lang = extractFenceLanguage(child);
      if (lang) return lang;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const className = (node.props as { className?: unknown }).className;
  if (typeof className !== "string") return null;
  const match = /(?:^|\s)language-([\w#+.-]+)/.exec(className);
  return match?.[1] ?? null;
}

interface MdLinkProps
  extends AnchorHTMLAttributes<HTMLAnchorElement>, ExtraProps {
  copyLabel: string;
  copiedLabel: string;
  openFailedLabel: string;
  onOpenFile?: (path: string) => void;
}

function MdLink({
  children,
  href,
  copyLabel,
  copiedLabel,
  openFailedLabel,
  onOpenFile,
}: MdLinkProps) {
  const { t } = useStrings();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const target = typeof href === "string" && href.length > 0 ? href : null;
  const label = textOf(children);
  const visibleLabel = label.length > 0 ? label : (target ?? "");

  // Workspace / file:// link -> clickable monochrome file chip (M04-safe button).
  if (target !== null) {
    const filePath = extractFileLinkPath(target);
    if (filePath !== null) {
      return (
        <button
          type="button"
          className="nex-md-file-chip"
          data-file-path={filePath}
          aria-label={t("md.openFileAria", { path: filePath })}
          onClick={() => onOpenFile?.(filePath)}
        >
          <FileTextIcon size={16} className="nex-md-file-chip-icon" />
          <span className="nex-md-file-chip-label">{visibleLabel}</span>
        </button>
      );
    }
  }

  const copy = async () => {
    if (target === null) return;
    try {
      await navigator.clipboard.writeText(target);
      setFailed(false);
      setCopied(true);
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setFailed(true);
    }
  };

  const open = () => {
    if (target === null) return;
    setOpenError(null);
    openExternalUrl(target).catch((err: unknown) => {
      const message =
        typeof err === "object" && err !== null && "message" in err
          ? (err as { message?: unknown }).message
          : null;
      setOpenError(
        typeof message === "string" && message.length > 0
          ? message
          : openFailedLabel
      );
    });
  };

  // Safe external http(s) URL: clean inline clickable button + hover URL tooltip
  // (skipped when label already equals target, e.g. GFM autolinks) + subtle
  // Copy icon button (zero <a href> DOM navigation sink).
  if (target !== null && isSafeHttpUrl(target)) {
    const inlineButton = (
      <button type="button" className="nex-md-link-inline" onClick={open}>
        {visibleLabel}
      </button>
    );
    return (
      <span className="nex-md-link nex-md-link-safe">
        {label === target ? (
          inlineButton
        ) : (
          <Tooltip label={target} side="top">
            {inlineButton}
          </Tooltip>
        )}
        {failed ? (
          <span className="nex-md-copy-failed">{t("common.copyFailed")}</span>
        ) : (
          <button
            type="button"
            className="nex-md-link-copy"
            aria-label={copied ? copiedLabel : copyLabel}
            onClick={() => void copy()}
          >
            {copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
          </button>
        )}
        {openError !== null && (
          <span className="nex-md-copy-failed">{openError}</span>
        )}
      </span>
    );
  }

  // Non-http(s) scheme (e.g. javascript:, data:) stays visibly exposed as inert
  // text with a copy-only button so nothing disguises an unsafe destination.
  return (
    <span className="nex-md-link">
      <span className="nex-md-link-text">{visibleLabel}</span>
      {target !== null && label !== target && (
        <span className="nex-md-link-target">{target}</span>
      )}
      {target !== null &&
        (failed ? (
          <span className="nex-md-copy-failed">{t("common.copyFailed")}</span>
        ) : (
          <button
            type="button"
            className="nex-md-copy"
            onClick={() => void copy()}
          >
            {copied ? copiedLabel : copyLabel}
          </button>
        ))}
    </span>
  );
}

function MdImage({
  alt,
  src,
}: ImgHTMLAttributes<HTMLImageElement> & ExtraProps) {
  if (typeof src === "string" && isAppImageSource(src)) {
    return (
      <img
        src={src}
        alt={typeof alt === "string" ? alt : ""}
        className="nex-md-img"
      />
    );
  }
  if (typeof alt !== "string" || alt.trim().length === 0) return null;
  return <span className="nex-md-img-alt">{alt}</span>;
}

interface MdFenceProps extends HTMLAttributes<HTMLPreElement>, ExtraProps {
  truncatedNote: string;
  copyLabel: string;
  copiedLabel: string;
  codeLabel: string;
}

function MdFence({
  children,
  truncatedNote,
  copyLabel,
  copiedLabel,
  codeLabel,
}: MdFenceProps) {
  const { t } = useStrings();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const resetTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const raw = textOf(children);
  const lang = extractFenceLanguage(children);
  const capped =
    raw.length > FENCE_RENDER_CAP ? raw.slice(0, FENCE_RENDER_CAP) : raw;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(raw);
      setFailed(false);
      setCopied(true);
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      resetTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setFailed(true);
    }
  };

  return (
    <div className="nex-md-fence">
      <div className="nex-md-fence-head">
        <span className="nex-md-fence-lang">{lang ?? codeLabel}</span>
        {failed ? (
          <span className="nex-md-copy-failed">{t("common.copyFailed")}</span>
        ) : (
          <button
            type="button"
            className="nex-md-fence-copy"
            onClick={() => void handleCopy()}
          >
            {copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
            <span>{copied ? copiedLabel : copyLabel}</span>
          </button>
        )}
      </div>
      <pre>
        <code>{capped}</code>
        {raw.length > FENCE_RENDER_CAP && (
          <span className="nex-md-code-note">{truncatedNote}</span>
        )}
      </pre>
    </div>
  );
}

interface MdInlineCodeProps extends HTMLAttributes<HTMLElement>, ExtraProps {
  onOpenFile?: (path: string) => void;
}

function MdInlineCode({ children, onOpenFile }: MdInlineCodeProps) {
  const { t } = useStrings();
  const raw = textOf(children);
  const filePath = extractWorkspaceFilePath(raw);
  if (filePath !== null) {
    return (
      <button
        type="button"
        className="nex-md-file-chip"
        data-file-path={filePath}
        aria-label={t("md.openFileAria", { path: filePath })}
        onClick={() => onOpenFile?.(filePath)}
      >
        <FileTextIcon size={16} className="nex-md-file-chip-icon" />
        <span className="nex-md-file-chip-label">{raw}</span>
      </button>
    );
  }
  return <code>{children}</code>;
}

function transformUrl(value: string, key: string): string | null {
  if (key === "src") return isAppImageSource(value) ? value : null;
  if (key === "href") return value;
  return defaultUrlTransform(value);
}

export interface MessageMarkdownProps {
  /** Persisted message id — memo key so unrelated thread renders never
   *  re-parse one body (§3.1 streaming note). */
  messageId: number;
  /** Model-authored markdown source. */
  content: string;
  /** Optional handler invoked when clicking a workspace file chip (#27, UI-PR 5). */
  onOpenFile?: (path: string) => void;
}

function MessageMarkdown({ content, onOpenFile }: MessageMarkdownProps) {
  const { t, locale } = useStrings();
  const components: Components = {
    a: (props) => (
      <MdLink
        {...props}
        copyLabel={t("md.copyLink")}
        copiedLabel={t("md.linkCopied")}
        openFailedLabel={t("md.openFailed")}
        onOpenFile={onOpenFile}
      />
    ),
    img: MdImage,
    code: (props) => <MdInlineCode {...props} onOpenFile={onOpenFile} />,
    pre: (props) => (
      <MdFence
        {...props}
        copyLabel={t("md.copyCode")}
        copiedLabel={t("md.codeCopied")}
        codeLabel={t("md.codeLabel")}
        truncatedNote={t("md.codeTruncated", {
          limit: FENCE_RENDER_CAP.toLocaleString(locale),
        })}
      />
    ),
  };
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={transformUrl}
      components={components}
    >
      {content}
    </ReactMarkdown>
  );
}

export default memo(
  MessageMarkdown,
  (prev, next) =>
    prev.messageId === next.messageId &&
    prev.content === next.content &&
    prev.onOpenFile === next.onOpenFile
);
