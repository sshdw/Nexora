//! Files tab inside RightOverviewPanel (Stage 13 UI-PR 5).
//! Workspace file tree + read-only file preview with line numbers. The backend
//! lists names separately from guarded prompt context previews.
//! Deep-linked from `MessageMarkdown` `.nex-md-file-chip` (`onOpenFile`).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  formatIpcError,
  listWorkspaceFileTree,
  previewPromptContext,
  type PromptContextView,
} from "../../lib/tauri";
import { useStrings } from "../../lib/useLocale";
import { useReducedMotion } from "../../lib/useReducedMotion";
import Button from "../Button";
import IconButton from "../IconButton";
import LoadingIndicator from "../LoadingIndicator";
import {
  ChevronRightIcon,
  FileTextIcon,
  FolderIcon,
  RefreshIcon,
  SearchIcon,
} from "../icons";
import PanelEmptyState from "./PanelEmptyState";

export interface FileDeepLink {
  path: string;
  token: number;
  workspaceRoot: string | null;
}

export interface FilesTabProps {
  workspaceRoot: string | null;
  conversationId: number | null;
  targetFile?: FileDeepLink | null;
}

export interface ParsedFileTarget {
  path: string;
  lineStart: number | null;
  lineEnd: number | null;
}

/** Parse optional `#L42`, `#L42-L55`, `#L42-55`, `:42`, `:42:5` line anchors. */
export function parseFileTarget(raw: string): ParsedFileTarget {
  const trimmed = raw.trim().replace(/\\/g, "/");
  let path = trimmed;
  let lineStart: number | null = null;
  let lineEnd: number | null = null;

  const hashMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(path);
  if (hashMatch) {
    path = path.slice(0, hashMatch.index);
    lineStart = Number(hashMatch[1]);
    lineEnd = hashMatch[2] ? Number(hashMatch[2]) : lineStart;
  } else {
    const colonMatch = /:(\d+)(?::\d+)?$/.exec(path);
    if (colonMatch) {
      path = path.slice(0, colonMatch.index);
      lineStart = Number(colonMatch[1]);
      lineEnd = lineStart;
    }
  }

  path = path.replace(/^\.\//, "").replace(/^\/+/, "");
  if (lineStart !== null && lineEnd !== null && lineEnd < lineStart) {
    [lineStart, lineEnd] = [lineEnd, lineStart];
  }
  return { path, lineStart, lineEnd };
}

type PreviewLanguage = "json" | "js" | "ts" | "tsx" | "rs" | "py" | "css" | "md";

const jsKeywords = "async await break case catch class const continue default else export extends false finally for from function if import in let new null of return super switch this throw true try typeof undefined var while yield";
const tsKeywords = jsKeywords + " as declare enum implements interface keyof namespace never readonly type unknown";
const previewSyntax: Record<PreviewLanguage, { comments: RegExp; keywords: string }> = {
  json: { comments: /(?!)$/, keywords: "true false null" },
  js: { comments: /\/\/.*|\/\*.*?(?:\*\/|$)/, keywords: jsKeywords },
  ts: { comments: /\/\/.*|\/\*.*?(?:\*\/|$)/, keywords: tsKeywords },
  tsx: { comments: /\/\/.*|\/\*.*?(?:\*\/|$)/, keywords: tsKeywords },
  rs: { comments: /\/\/.*|\/\*.*?(?:\*\/|$)/, keywords: "as async await break const continue crate dyn else enum false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while" },
  py: { comments: /#.*/, keywords: "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda nonlocal None not or pass raise return True try while with yield" },
  css: { comments: /\/\*.*?(?:\*\/|$)/, keywords: "@container @font-face @import @keyframes @layer @media @supports !important" },
  md: { comments: /<!--.*?(?:-->|$)/, keywords: "" },
};

const previewStringPattern = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60`;
function previewTokens(comments: RegExp): RegExp {
  return new RegExp(
    [`(?<comment>${comments.source})`, `(?<string>${previewStringPattern})`,
      String.raw`(?<word>[@!]?[A-Za-z_][\w-]*)`, String.raw`(?<punctuation>[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])`].join("|"),
    "g"
  );
}

const previewLexers = new Map(Object.entries(previewSyntax).map(([language, { comments, keywords }]) =>
  [language, { tokens: previewTokens(comments), keywords: new Set(keywords.split(" ")) }]
));

function highlightLine(line: string, language: string): ReactNode {
  const lexer = previewLexers.get(language);
  if (!lexer) return line;
  const { tokens, keywords } = lexer;
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of line.matchAll(tokens)) {
    const index = match.index!;
    if (index > offset) parts.push(line.slice(offset, index));
    const kind = match.groups?.comment !== undefined ? "comment"
      : match.groups?.string !== undefined ? "string"
      : match.groups?.word !== undefined
        ? (keywords.has(match[0]) ? "keyword" : null)
        : "punctuation";
    parts.push(kind ? <span key={index} className={"nex-files-syntax-" + kind}>{match[0]}</span> : match[0]);
    offset = index + match[0].length;
  }
  if (offset < line.length) parts.push(line.slice(offset));
  return parts;
}

interface FileTree {
  folders: Map<string, FileTree>;
  files: Array<{ path: string; name: string }>;
}

function buildFileTree(files: readonly string[]): FileTree {
  const root: FileTree = { folders: new Map(), files: [] };
  for (const path of files) {
    const parts = path.split("/");
    const name = parts.pop()!;
    let folder = root;
    for (const part of parts) {
      let next = folder.folders.get(part);
      if (!next) {
        next = { folders: new Map(), files: [] };
        folder.folders.set(part, next);
      }
      folder = next;
    }
    folder.files.push({ path, name });
  }
  return root;
}

export default function FilesTab(props: FilesTabProps) {
  // The scope boundary belongs to Files, not to a specific parent. Reset
  // requests, selection, filters and disclosure state on every root change.
  return <WorkspaceFiles key={props.workspaceRoot} {...props} />;
}

function WorkspaceFiles({
  workspaceRoot,
  conversationId,
  targetFile = null,
}: FilesTabProps) {
  const { t } = useStrings();
  const reducedMotion = useReducedMotion();
  const [filter, setFilter] = useState("");
  const [folderDisclosure, setFolderDisclosure] = useState(() => new Map<string, boolean>());
  const [searchDisclosure, setSearchDisclosure] = useState(() => new Map<string, boolean>());
  const [files, setFiles] = useState<string[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listTruncated, setListTruncated] = useState(false);
  const [listAllIgnored, setListAllIgnored] = useState(false);
  const [revealedFolder, setRevealedFolder] = useState<string | null>(null);
  const [listError, setListError] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [highlightRange, setHighlightRange] = useState<{
    start: number;
    end: number;
  } | null>(null);
  const [preview, setPreview] = useState<PromptContextView | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const listSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const highlightedLineRef = useRef<HTMLDivElement | null>(null);
  const revealedFolderRef = useRef<HTMLButtonElement | null>(null);
  const lastDeepLinkTokenRef = useRef<number | null>(null);
  const prevConversationIdRef = useRef<number | null>(conversationId);

  const loadFileList = useCallback(async () => {
    if (workspaceRoot === null) return;
    const seq = ++listSeqRef.current;
    setListLoading(true);
    setListError(false);
    try {
      const result = await listWorkspaceFileTree(workspaceRoot);
      if (listSeqRef.current !== seq) return;
      setFiles(result.files);
      setListTruncated(result.truncated);
      setListAllIgnored(result.all_ignored === true && !result.truncated);
    } catch {
      if (listSeqRef.current !== seq) return;
      setFiles([]);
      setListTruncated(false);
      setListAllIgnored(false);
      setListError(true);
    } finally {
      if (listSeqRef.current === seq) setListLoading(false);
    }
  }, [workspaceRoot]);

  useEffect(() => {
    void loadFileList();
    return () => {
      listSeqRef.current += 1;
    };
  }, [loadFileList]);

  useEffect(() => () => {
    previewSeqRef.current += 1;
  }, []);

  const fetchFilePreview = useCallback(async (convId: number, path: string) => {
    if (workspaceRoot === null) return;
    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const view = await previewPromptContext(convId, {
        kind: "file",
        path,
      }, workspaceRoot);
      if (previewSeqRef.current !== seq) return;
      setPreview(view);
    } catch (cause) {
      if (previewSeqRef.current !== seq) return;
      setPreview(null);
      setPreviewError(formatIpcError(cause));
    } finally {
      if (previewSeqRef.current === seq) {
        setPreviewLoading(false);
      }
    }
  }, [workspaceRoot]);

  const openFile = useCallback(
    async (parsed: ParsedFileTarget) => {
      if (!parsed.path) return;
      setSelectedPath(parsed.path);
      setRevealedFolder(null);
      setHighlightRange(
        parsed.lineStart !== null
          ? { start: parsed.lineStart, end: parsed.lineEnd ?? parsed.lineStart }
          : null
      );
      if (conversationId === null) {
        previewSeqRef.current += 1;
        setPreview(null);
        setPreviewError(null);
        setPreviewLoading(false);
        return;
      }

      await fetchFilePreview(conversationId, parsed.path);
    },
    [conversationId, fetchFilePreview]
  );

  // Auto-load a pre-selected file once a conversation becomes active, or clear
  // preview calmly when returning to a null draft thread.
  useEffect(() => {
    const prev = prevConversationIdRef.current;
    prevConversationIdRef.current = conversationId;
    if (conversationId === null) {
      previewSeqRef.current += 1;
      setPreview(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    if (selectedPath && (prev === null || prev !== conversationId)) {
      void fetchFilePreview(conversationId, selectedPath);
    }
  }, [conversationId, selectedPath, fetchFilePreview]);

  // React to deep-link clicks from MessageMarkdown `.nex-md-file-chip`.
  useEffect(() => {
    if (!targetFile || workspaceRoot === null || targetFile.workspaceRoot !== workspaceRoot ||
        targetFile.token === lastDeepLinkTokenRef.current) {
      return;
    }
    lastDeepLinkTokenRef.current = targetFile.token;
    void openFile(parseFileTarget(targetFile.path));
  }, [targetFile, openFile, workspaceRoot]);

  // Scroll highlighted anchor line into view after file preview renders.
  useEffect(() => {
    if (!preview || !highlightRange) return;
    highlightedLineRef.current?.scrollIntoView?.({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "center",
    });
  }, [preview, highlightRange, reducedMotion]);

  const filteredFiles = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return files;
    return files.filter((p) => p.toLowerCase().includes(q));
  }, [files, filter]);

  const fileTree = useMemo(() => buildFileTree(filteredFiles), [filteredFiles]);
  const searching = filter.trim().length > 0;

  useEffect(() => {
    if (revealedFolder) {
      revealedFolderRef.current?.focus({ preventScroll: true });
      revealedFolderRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [revealedFolder]);

  function revealFolder(prefix: string) {
    setFilter("");
    setFolderDisclosure((current) => {
      const next = new Map(current);
      const parts = prefix.split("/");
      for (let depth = 1; depth <= parts.length; depth += 1) {
        next.set(parts.slice(0, depth).join("/"), true);
      }
      return next;
    });
    if (prefix === revealedFolder) {
      revealedFolderRef.current?.focus({ preventScroll: true });
      revealedFolderRef.current?.scrollIntoView?.({ block: "nearest" });
    }
    setRevealedFolder(prefix);
  }

  function renderTree(tree: FileTree, parent = "") {
    return (
      <ul className="nex-files-list" role="list">
        {[...tree.folders].map(([name, children]) => {
          const path = parent ? `${parent}/${name}` : name;
          const disclosure = searching ? searchDisclosure : folderDisclosure;
          const expanded = disclosure.get(path) ?? (searching || Boolean(selectedPath?.startsWith(`${path}/`)));
          return (
            <li key={path}>
              <button
                type="button"
                className={"nex-files-row nex-files-folder-row" + (path === revealedFolder ? " is-selected" : "")}
                ref={path === revealedFolder ? revealedFolderRef : undefined}
                aria-expanded={expanded}
                title={path}
                onClick={() => (searching ? setSearchDisclosure : setFolderDisclosure)(
                  (current) => new Map(current).set(path, !expanded)
                )}
              >
                <span className="nex-files-disclosure" aria-hidden="true">{expanded ? "−" : "+"}</span>
                <FolderIcon size={16} />
                <span className="nex-files-row-name">{name}</span>
              </button>
              {expanded && renderTree(children, path)}
            </li>
          );
        })}
        {tree.files.map(({ path, name }) => {
          const selected = path === selectedPath;
          return (
            <li key={path}>
              <button
                type="button"
                className={"nex-files-row" + (selected ? " is-selected" : "")}
                aria-current={selected ? "true" : undefined}
                title={path}
                onClick={() => void openFile({ path, lineStart: null, lineEnd: null })}
              >
                <FileTextIcon size={16} />
                <span className="nex-files-row-name">{name}</span>
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  const handleOpenQuery = () => {
    if (searching) void openFile(parseFileTarget(filter));
  };

  const lines = useMemo(
    () => (preview ? preview.text.split(/\r?\n/) : []),
    [preview]
  );

  const basename = selectedPath?.split("/").pop();
  const previewLanguage = basename?.includes(".") ? basename.split(".").pop()!.toLowerCase() : "";

  const anchorLabel = useMemo(() => {
    if (!highlightRange) return null;
    if (highlightRange.end > highlightRange.start) {
      return t("inspector.filesLineRange", {
        start: highlightRange.start,
        end: highlightRange.end,
      });
    }
    return t("inspector.filesLineSingle", { start: highlightRange.start });
  }, [highlightRange, t]);

  return (
    <div className="nex-files-tab">
      <div className="nex-files-toolbar">
        <div className="nex-files-search-field">
          <SearchIcon size={16} className="nex-files-search-icon" />
          <input
            type="text"
            name="files-filter"
            autoComplete="off"
            spellCheck={false}
            className="nex-files-search-input"
            aria-label={t("inspector.filesFilterAria")}
            placeholder={t("inspector.filesFilterPh")}
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value);
              setSearchDisclosure(new Map());
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                handleOpenQuery();
              }
            }}
          />
        </div>
        {filter.trim().length > 0 && (
          <Button variant="quiet" size="sm" onClick={handleOpenQuery}>
            {t("inspector.filesOpenPath")}
          </Button>
        )}
        <IconButton
          size="sm"
          tooltipPortal
          tooltipSide="bottom"
          tooltipAlign="end"
          label={t("inspector.filesRefresh")}
          disabled={listLoading || workspaceRoot === null}
          onClick={() => void loadFileList()}
        >
          <RefreshIcon size={16} />
        </IconButton>
      </div>

      <div
        className="nex-files-list-wrap"
        role="region"
        aria-label={t("inspector.filesListAria")}
      >
        {listLoading && files.length === 0 ? (
          <LoadingIndicator label={t("common.loading")} size="sm" />
        ) : listError ? (
          <PanelEmptyState
            compact
            icon={<FolderIcon size={20} />}
            title={t("inspector.filesListUnavailable")}
          />
        ) : filteredFiles.length === 0 ? (
          <PanelEmptyState
            compact
            icon={searching ? <SearchIcon size={20} /> : <FolderIcon size={20} />}
            title={searching ? t("inspector.filesNoMatchTitle") : t("inspector.filesEmptyTitle")}
            description={searching ? t("inspector.filesNoMatch")
              : listAllIgnored ? t("inspector.filesAllIgnored") : t("inspector.filesEmpty")}
          />
        ) : renderTree(fileTree)}
        {listTruncated && (
          <p className="nex-files-notice" role="note">
            {t("inspector.filesListTruncated")}
          </p>
        )}
      </div>

      <div className="nex-files-preview">
        {selectedPath ? (
          <>
            <div className="nex-files-preview-head">
              <nav className="nex-files-preview-path" aria-label={t("inspector.filesBreadcrumb")} title={selectedPath}>
                <ol role="list">
                  {selectedPath.split("/").map((part, index, parts) => (
                    <li key={index} aria-current={index === parts.length - 1 ? "page" : undefined}>
                      {index > 0 && <ChevronRightIcon size={16} />}
                      {index === parts.length - 1 ? <span>{part}</span> : (
                        <button type="button" onClick={() => revealFolder(parts.slice(0, index + 1).join("/"))}>
                          {part}
                        </button>
                      )}
                    </li>
                  ))}
                </ol>
              </nav>
              {preview && !preview.omitted && (
                <span className="nex-files-preview-meta">{t("inspector.filesLineCount", { n: lines.length })}</span>
              )}
              {anchorLabel && (
                <span className="nex-files-preview-anchor">{anchorLabel}</span>
              )}
            </div>
            {conversationId === null ? (
              <PanelEmptyState
                icon={<FileTextIcon size={20} />}
                title={t("inspector.filesNoConversationTitle")}
                description={t("inspector.filesNoConversation")}
              />
            ) : previewLoading ? (
              <div className="nex-inspector-scroll">
                <LoadingIndicator
                  label={t("inspector.filesLoading")}
                  size="sm"
                />
              </div>
            ) : previewError ? (
              <div className="nex-inspector-scroll">
                <p className="nex-composer-error" role="alert">
                  {previewError}
                </p>
              </div>
            ) : preview ? (
              <>
                <div className="nex-files-code-scroll" tabIndex={0}>
                  {lines.map((line, index) => {
                    const lineNumber = index + 1;
                    const highlighted =
                      highlightRange !== null &&
                      lineNumber >= highlightRange.start &&
                      lineNumber <= highlightRange.end;
                    return (
                      <div
                        key={lineNumber}
                        ref={
                          highlighted && lineNumber === highlightRange.start
                            ? highlightedLineRef
                            : undefined
                        }
                        data-line={lineNumber}
                        className={
                          "nex-files-code-line" +
                          (highlighted ? " is-highlighted" : "")
                        }
                      >
                        <span className="nex-files-line-num">{lineNumber}</span>
                        <span className="nex-files-line-text">{highlightLine(line, previewLanguage)}</span>
                      </div>
                    );
                  })}
                </div>
                {preview.omitted && (
                  <p className="nex-files-notice" role="note">
                    {t("inspector.filesTruncated")}
                  </p>
                )}
              </>
            ) : null}
          </>
        ) : (
          <PanelEmptyState
            icon={<FileTextIcon size={20} />}
            title={
              conversationId === null
                ? t("inspector.filesNoConversationTitle")
                : t("inspector.filesSelectTitle")
            }
            description={
              conversationId === null
                ? t("inspector.filesNoConversation")
                : t("inspector.filesSelectHint")
            }
          />
        )}
      </div>
    </div>
  );
}
