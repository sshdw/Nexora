import { useEffect, useState } from "react";
import { previewPromptContext, updatePromptSkill, viewPromptSkill } from "../lib/tauri";
import type {
  PromptContextView, PromptSkill, PromptSkillView, SkillAction,
} from "../lib/tauri";
import type { ComposerContextState, PromptSheet } from "../lib/useComposerContext";
import { useStrings } from "../lib/useLocale";
import { markSetupSkillsViewed } from "../lib/useSetupChecklist";
import Button from "./Button";
import ModalShell from "./Modal";
import { Checkbox } from "./ui/checkbox";

function errorMessage(error: unknown, fallback: string) {
  if (typeof error === "object" && error !== null && "message" in error
      && typeof error.message === "string") return error.message;
  return fallback;
}

interface Props {
  conversationId: number;
  state: ComposerContextState;
  sheet: PromptSheet;
  showNoShell?: boolean;
  onUseSkill: (skill: PromptSkill) => void;
  onReview?: (view: PromptContextView) => Promise<boolean>;
}

export default function ComposerPromptSheet({
  conversationId, state, sheet, showNoShell, onUseSkill, onReview,
}: Props) {
  const { locale, t } = useStrings();
  const [path, setPath] = useState("");
  const [preview, setPreview] = useState<PromptContextView | null>(null);
  const [skill, setSkill] = useState<PromptSkillView | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const skillRef = sheet.kind === "skill" ? sheet.skill.reference : null;
  const review = sheet.kind === "review";
  const close = () => state.setSheet(null);

  useEffect(() => {
    if (sheet.kind === "skill") {
      markSetupSkillsViewed();
    }
  }, [sheet.kind]);

  useEffect(() => {
    if (!skillRef && !review) return;
    let cancelled = false;
    setLoading(true);
    const work = skillRef
      ? viewPromptSkill(conversationId, skillRef).then((result) => {
          if (!cancelled) setSkill(result);
        })
      : previewPromptContext(conversationId, { kind: "diff", path: null }).then((result) => {
          if (!cancelled) setPreview(result);
        });
    void work.catch((cause) => {
      if (!cancelled) setError(errorMessage(cause, t("prompt.unavailable")));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [conversationId, review, skillRef, t]);

  async function changeSkill(action: SkillAction) {
    if (!skill || busy) return;
    setBusy(true);
    setError(null);
    try {
      const summary = await updatePromptSkill(conversationId, skill.summary.reference, action, locale);
      setSkill({ ...skill, summary });
      state.updateSkill(summary);
    } catch (cause) {
      const trustDeclined = action === "trust" && typeof cause === "object" && cause !== null
        && "kind" in cause && cause.kind === "confirmationRequired";
      setError(trustDeclined ? t("prompt.trustDeclined") : errorMessage(cause, t("prompt.unavailable")));
    } finally {
      setBusy(false);
    }
  }

  async function previewReviewDiff() {
    if (!review || loading || busy) return;
    const value = path.trim();
    setBusy(true);
    setError(null);
    setPreview(null);
    try {
      setPreview(await previewPromptContext(conversationId, { kind: "diff", path: value || null }));
    } catch (cause) {
      setError(errorMessage(cause, t("prompt.unavailable")));
    } finally {
      setBusy(false);
    }
  }

  const title = sheet.kind === "skill" ? `/${sheet.skill.name}` : t("prompt.reviewTitle");
  const summary = skill?.summary;

  return (
    <ModalShell title={title} busy={busy} onClose={close} sheet>
      <div className="nex-prompt-sheet">
        {showNoShell && <p className="nex-prompt-sheet-note">{t("prompt.noShell")}</p>}
        {loading && <p role="status">{t("common.loading")}</p>}
        {error && <p role="alert">{error}</p>}
        {summary && skill && (
          <>
            <p>{summary.description}</p>
            <dl className="nex-prompt-pin">
              <dt>{t(summary.scope === "personal" ? "prompt.personal" : "prompt.project")}</dt>
              <dd><code>{summary.path}</code></dd>
              {summary.commit && <><dt>Git</dt><dd><code>{summary.commit}</code></dd></>}
              <dt>SHA-256</dt>
              <dd><code>{summary.sha256}</code></dd>
            </dl>
            <pre className="nex-prompt-sheet-preview" tabIndex={0}>{skill.text}</pre>
            <div className="nex-prompt-actions">
              {!summary.trusted && <Button variant="secondary" loading={busy}
                onClick={() => void changeSkill("trust")}>{t("prompt.trust")}</Button>}
              <Button disabled={busy} onClick={() => void changeSkill(summary.enabled ? "disable" : "enable")}>
                {t(summary.enabled ? "prompt.disable" : "prompt.enable")}
              </Button>
              {summary.enabled && summary.trusted && (
                <label className="nex-prompt-toggle">
                  <Checkbox
                    checked={summary.auto_select}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      void changeSkill(
                        checked
                          ? "enable_auto_selection"
                          : "disable_auto_selection"
                      )
                    }
                  />
                  <span>{t("prompt.autoSelect")}</span>
                </label>
              )}
              <Button variant="primary" disabled={busy || !summary.enabled || !summary.trusted}
                onClick={() => { state.includeSkill(summary); onUseSkill(summary); }}>
                {t("prompt.include")}
              </Button>
            </div>
          </>
        )}
        {review && (
          <>
            <p>{t("prompt.reviewScope")}</p>
            <form className="nex-prompt-form" onSubmit={(event) => {
              event.preventDefault();
              void previewReviewDiff();
            }}>
              <label>
                {t("prompt.diffPath")}
                <input className="nex-prompt-sheet-field" value={path} disabled={busy || loading}
                  maxLength={1024}
                  onChange={(event) => { setPath(event.currentTarget.value); setPreview(null); }} />
              </label>
              <Button type="submit" variant="secondary" loading={busy} disabled={loading}>
                {t("prompt.preview")}
              </Button>
            </form>
          </>
        )}
        {review && preview && (
          <>
            <p><code>{preview.label}</code></p>
            {preview.omitted && <p role="status">{t("prompt.reviewPartial")}</p>}
            <pre className="nex-prompt-sheet-preview" tabIndex={0}>{preview.text}</pre>
            <div className="nex-prompt-actions">
              <Button variant="primary" loading={busy} onClick={() => {
                if (!onReview) return;
                setBusy(true);
                void onReview(preview).then((sent) => {
                  if (sent) close();
                  else setError(t("prompt.reviewFailed"));
                }).finally(() => setBusy(false));
              }}>{t("prompt.sendReview")}</Button>
            </div>
          </>
        )}
        <div className="nex-prompt-actions">
          <Button disabled={busy} onClick={close}>{t("common.close")}</Button>
        </div>
      </div>
    </ModalShell>
  );
}
