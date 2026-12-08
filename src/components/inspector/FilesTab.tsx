//! Files tab inside RightOverviewPanel (Stage 13 UI-PR 5).
//! Workspace file list/tree + read-only file preview with line numbers,
//! reusing backend `previewPromptContext` (bounded to workspace_root with M04
//! sensitive-file deny-read guards) and `gitInfo` for modified workspace paths.
//! Deep-linked from `MessageMarkdown` `.nex-md-file-chip` (`onOpenFile`).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  formatIpcError,
  gitInfo,
  previewPromptContext,
  type PromptContextView,
} from "../../lib/tauri";
import { useStrings } from "../../lib/useLocale";
import { useReducedMotion } from "../../lib/useReducedMotion";
import Button from "../Button";
import IconButton from "../IconButton";
import LoadingIndicator from "../LoadingIndicator";
import {
  FileTextIcon,
  FolderIcon,
  RefreshIcon,
  SearchIcon,
} from "../icons";
import PanelEmptyState from "./PanelEmptyState";

export interface FileDeepLink {
  path: string;
  token: number;
}

export interface FilesTabProps {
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

/** Extract relative file paths emitted by `previewPromptContext` folder scans. */
export function parseFolderPreviewPaths(text: string): string[] {
  const paths: string[] = [];
  const pattern = /^---\s+(.+?)\s+---$/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const candidate = (match[1] ?? "").trim().replace(/\\/g, "/");
    if (candidate && !paths.includes(candidate)) {
      paths.push(candidate);
    }
  }
  return paths;
}

function splitDirAndName(filePath: string): { dir: string; name: string } {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { dir: ".", name: normalized };
  return { dir: normalized.slice(0, idx), name: normalized.slice(idx + 1) };
}

export default function FilesTab({
  conversationId,
  targetFile = null,
}: FilesTabProps) {
  const { t } = useStrings();
  const reducedMotion = useReducedMotion();
  const [filter, setFilter] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [highlightRange, setHighlightRange] = useState<{
    start: number;
    end: number;
  } | null>(null);
  const [preview, setPreview] = useState<PromptContextView | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const previewSeqRef = useRef(0);
  const highlightedLineRef = useRef<HTMLDivElement | null>(null);
  const lastDeepLinkTokenRef = useRef<number | null>(null);
  const prevConversationIdRef = useRef<number | null>(conversationId);

  const loadFileList = useCallback(async () => {
    setListLoading(true);
    try {
      const discovered = new Set<string>();
      const [folderResult, gitResult] = await Promise.all([
        conversationId !== null
          ? previewPromptContext(conversationId, {
              kind: "folder",
              path: ".",
            }).catch(() => null)
          : Promise.resolve(null),
        gitInfo(1).catch(() => null),
      ]);
      if (folderResult?.text) {
        for (const p of parseFolderPreviewPaths(folderResult.text)) {
          discovered.add(p);
        }
      }
      if (gitResult?.files) {
        for (const entry of gitResult.files) {
          if (entry.path) discovered.add(entry.path.replace(/\\/g, "/"));
        }
      }
      setFiles((prev) => {
        const merged = new Set([...prev, ...discovered]);
        return [...merged].sort((a, b) => a.localeCompare(b));
      });
    } finally {
      setListLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    void loadFileList();
  }, [loadFileList]);

  const fetchFilePreview = useCallback(async (convId: number, path: string) => {
    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const view = await previewPromptContext(convId, {
        kind: "file",
        path,
      });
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
  }, []);

  const openFile = useCallback(
    async (rawPath: string) => {
      const parsed = parseFileTarget(rawPath);
      if (!parsed.path) return;
      setSelectedPath(parsed.path);
      setHighlightRange(
        parsed.lineStart !== null
          ? { start: parsed.lineStart, end: parsed.lineEnd ?? parsed.lineStart }
          : null
      );
      setFiles((prev) =>
        prev.includes(parsed.path)
          ? prev
          : [...prev, parsed.path].sort((a, b) => a.localeCompare(b))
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
    if (!targetFile || targetFile.token === lastDeepLinkTokenRef.current) {
      return;
    }
    lastDeepLinkTokenRef.current = targetFile.token;
    void openFile(targetFile.path);
  }, [targetFile, openFile]);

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

  const groupedFiles = useMemo(() => {
    const groups = new Map<string, Array<{ full: string; name: string }>>();
    for (const full of filteredFiles) {
      const { dir, name } = splitDirAndName(full);
      const list = groups.get(dir);
      if (list) list.push({ full, name });
      else groups.set(dir, [{ full, name }]);
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filteredFiles]);

  const handleOpenQuery = () => {
    const trimmed = filter.trim();
    if (!trimmed) return;
    void openFile(trimmed);
  };

  const lines = useMemo(
    () => (preview ? preview.text.split(/\r?\n/) : []),
    [preview]
  );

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
            className="nex-files-search-input"
            aria-label={t("inspector.filesFilterAria")}
            placeholder={t("inspector.filesFilterPh")}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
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
          disabled={listLoading}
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
        ) : groupedFiles.length === 0 ? (
          <PanelEmptyState
            compact
            icon={
              filter.trim().length > 0 ? (
                <SearchIcon size={20} />
              ) : (
                <FolderIcon size={20} />
              )
            }
            title={
              filter.trim().length > 0
                ? t("inspector.filesNoMatchTitle")
                : t("inspector.filesEmptyTitle")
            }
            description={
              filter.trim().length > 0
                ? t("inspector.filesNoMatch")
                : t("inspector.filesEmpty")
            }
          />
        ) : (
          groupedFiles.map(([dir, entries]) => (
            <div key={dir} className="nex-files-folder-group">
              <div className="nex-files-folder-label">
                <FolderIcon size={16} />
                <span>{dir}</span>
              </div>
              <ul className="nex-files-list">
                {entries.map((entry) => {
                  const selected = entry.full === selectedPath;
                  return (
                    <li key={entry.full}>
                      <button
                        type="button"
                        className={
                          "nex-files-row" + (selected ? " is-selected" : "")
                        }
                        aria-current={selected ? "true" : undefined}
                        onClick={() => void openFile(entry.full)}
                      >
                        <FileTextIcon size={16} />
                        <span className="nex-files-row-name">{entry.name}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))
        )}
      </div>

      <div className="nex-files-preview">
        {selectedPath ? (
          <>
            <div className="nex-files-preview-head">
              <span className="nex-files-preview-path">{selectedPath}</span>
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
                        <span className="nex-files-line-text">{line}</span>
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
