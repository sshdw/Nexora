import { useEffect, useId, useRef, useState } from "react";
import type { AccessProfile } from "../lib/tauri";
import type {
  AccessProfileStore,
  SetAccessProfileOptions,
} from "../lib/useAccessProfile";
import { useStrings } from "../lib/useLocale";
import SegmentedGroup from "./SegmentedGroup";
import ConfirmDialog from "./ConfirmDialog";
import {
  CheckIcon,
  HandIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "./icons";

const ACCESS_PROFILES: readonly AccessProfile[] = [
  "supervised",
  "standard",
  "full_access",
];

export function AccessProfileIcon({
  profile,
  className,
}: {
  profile: AccessProfile;
  className?: string;
}) {
  if (profile === "supervised") {
    return <HandIcon size={16} className={className} />;
  }
  if (profile === "standard") {
    return <ShieldCheckIcon size={16} className={className} />;
  }
  return <ShieldAlertIcon size={16} className={className} />;
}

export default function AccessProfileControl({
  store,
  onProfileChange,
  showLabel = true,
  segmentedClassName,
  activationLocked = false,
  feedbackScope,
  saveCompletionId,
  onSaveCompletionShown,
  variant = "segmented",
}: {
  store: AccessProfileStore;
  onProfileChange?: (
    profile: AccessProfile,
    options?: SetAccessProfileOptions
  ) => Promise<string | null>;
  showLabel?: boolean;
  segmentedClassName?: string;
  activationLocked?: boolean;
  feedbackScope?: string | object;
  saveCompletionId?: number;
  onSaveCompletionShown?: (id: number) => void;
  variant?: "segmented" | "list";
}) {
  const { t } = useStrings();
  const baseId = useId();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [confirmFullAccessOpen, setConfirmFullAccessOpen] = useState(false);
  const [confirmationFailure, setConfirmationFailure] = useState<{
    scope: typeof feedbackScope;
    message: string;
    visible: boolean;
  } | null>(null);
  const scopedConfirmationFailure = confirmationFailure?.scope === feedbackScope
    ? confirmationFailure : null;
  const [presentedSave, setPresentedSave] = useState<{
    id: number;
    scope: typeof feedbackScope;
  } | null>(null);
  useEffect(() => {
    if (saveCompletionId !== undefined && !store.saving && !confirmFullAccessOpen) {
      // Present in an already-mounted live region, after Full confirmation
      // has released its inert background. Then consume this operation's
      // ID so a modal or pane re-entry cannot publish it again.
      if (presentedSave?.id === saveCompletionId && presentedSave.scope === feedbackScope) {
        onSaveCompletionShown?.(saveCompletionId);
      } else {
        setPresentedSave({ id: saveCompletionId, scope: feedbackScope });
      }
    } else if (presentedSave && (
      presentedSave.scope !== feedbackScope || store.saving || confirmFullAccessOpen
    )) {
      setPresentedSave(null);
    }
  }, [saveCompletionId, store.saving, confirmFullAccessOpen, feedbackScope,
    presentedSave, onSaveCompletionShown]);
  const writeLocked = activationLocked || store.saving;
  const disabled = store.loading || writeLocked;

  const applyProfile = (
    target: AccessProfile,
    options?: SetAccessProfileOptions
  ) => {
    const handler = onProfileChange ?? store.setProfile;
    return options !== undefined ? handler(target, options) : handler(target);
  };

  const requestProfile = (target: AccessProfile) => {
    setPresentedSave(null);
    if (
      target === "full_access" &&
      !store.fullAccessAcknowledged &&
      store.profile !== "full_access"
    ) {
      setConfirmFullAccessOpen(true);
      return;
    }
    setConfirmationFailure(null);
    void applyProfile(target);
  };

  const handleConfirmFullAccess = async () => {
    setConfirmationFailure(null);
    const err = await applyProfile("full_access", {
      acknowledgeFullAccess: true,
    });
    if (!err) {
      setConfirmFullAccessOpen(false);
    } else if (variant === "segmented") {
      setConfirmationFailure({ scope: feedbackScope, message: err, visible: true });
    }
  };

  const confirmModal = confirmFullAccessOpen ? (
    <ConfirmDialog
      title={t("access.fullAccessConfirmTitle")}
      body={t("access.fullAccessConfirmBody")}
      confirmLabel={t("access.fullAccessConfirmAction")}
      danger
      busy={writeLocked}
      error={scopedConfirmationFailure?.visible
        ? scopedConfirmationFailure.message : undefined}
      onConfirm={() => void handleConfirmFullAccess()}
      onCancel={() => {
        setConfirmationFailure((previous) => previous
          ? { ...previous, visible: false } : null);
        setConfirmFullAccessOpen(false);
      }}
    />
  ) : null;

  if (variant === "list") {
    const moveFocus = (nextIdx: number) => {
      const target = ACCESS_PROFILES[nextIdx];
      if (!target) return;
      optionRefs.current[nextIdx]?.focus();
      requestProfile(target);
    };

    return (
      <div className="nex-access-list-wrap" aria-busy={disabled}>
        <p className="nex-access-list-header">{t("access.menuHeading")}</p>
        <div
          className="nex-access-list"
          role="radiogroup"
          aria-label={t("access.label")}
        >
          {ACCESS_PROFILES.map((profile, idx) => {
            const selected = store.profile === profile;
            const title = t(`access.${profile}`);
            const desc = t(`access.hint.${profile}`);
            const descId = `${baseId}-${profile}-desc`;
            return (
              <button
                key={profile}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={title}
                aria-describedby={descId}
                tabIndex={selected ? 0 : -1}
                disabled={store.loading}
                aria-disabled={writeLocked || undefined}
                className="nex-access-option"
                onClick={() => { if (!disabled) requestProfile(profile); }}
                onKeyDown={(event) => {
                  if (disabled) return;
                  if (event.key === "ArrowDown" || event.key === "ArrowRight") {
                    event.preventDefault();
                    moveFocus((idx + 1) % ACCESS_PROFILES.length);
                  } else if (
                    event.key === "ArrowUp" ||
                    event.key === "ArrowLeft"
                  ) {
                    event.preventDefault();
                    moveFocus(
                      (idx - 1 + ACCESS_PROFILES.length) %
                        ACCESS_PROFILES.length
                    );
                  } else if (event.key === "Home") {
                    event.preventDefault();
                    moveFocus(0);
                  } else if (event.key === "End") {
                    event.preventDefault();
                    moveFocus(ACCESS_PROFILES.length - 1);
                  }
                }}
              >
                <span className="nex-access-option-icon" aria-hidden="true">
                  <AccessProfileIcon profile={profile} />
                </span>
                <span className="nex-access-option-body">
                  <span className="nex-access-option-title">{title}</span>
                  <span id={descId} className="nex-access-option-desc">
                    {desc}
                  </span>
                </span>
                {selected && (
                  <span className="nex-access-option-check" aria-hidden="true">
                    <CheckIcon size={16} />
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {store.saving && (
          <p className="nex-settings-hint" role="status">
            {t("access.saving")}
          </p>
        )}
        {store.error && (
          <p className="nex-settings-error" role="alert">
            {store.error}
          </p>
        )}
        {confirmModal}
      </div>
    );
  }

  return (
    <div className="nex-settings-field">
      {showLabel && (
        <span className="nex-settings-label">{t("access.label")}</span>
      )}
      <SegmentedGroup
        className={segmentedClassName}
        label={t("access.label")}
        semantics="radio"
        value={store.profile}
        activationLocked={writeLocked}
        aria-busy={store.saving || undefined}
        onChange={requestProfile}
        options={ACCESS_PROFILES.map((profile) => ({
          value: profile,
          label: t(`access.${profile}`),
          disabled: store.loading,
        }))}
      />
      {/* Stack the localized hints in one track. Its intrinsic height follows
          the longest translation at the actual pane width, not the active mode. */}
      <div className="nex-access-hints">
        {ACCESS_PROFILES.map((profile) => (
          <span
            key={profile}
            className="nex-autonomy-explain"
            aria-hidden={profile !== store.profile || undefined}
          >
            {t(`access.hint.${profile}`)}
          </span>
        ))}
      </div>
      <div className="nex-access-feedback">
        <p className="nex-settings-hint" role="status">
          {store.saving
            ? t("access.saving")
            : presentedSave && presentedSave.scope === feedbackScope && !confirmFullAccessOpen
              ? <span key={presentedSave.id}>{t("access.saved")}</span>
              : null}
        </p>
        {/* A failed confirmation belongs to the dialog, not the inert
            background; dismissing it must not announce the same error again. */}
        {store.error && !store.saving && !confirmFullAccessOpen &&
          store.error !== scopedConfirmationFailure?.message && (
          <p className="nex-settings-error" role="alert" tabIndex={0}>
            {store.error}
          </p>
        )}
      </div>
      {confirmModal}
    </div>
  );
}
