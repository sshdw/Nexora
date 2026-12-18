//! Confirmation dialog (0.3.0 visual reset).
//!
//! Shared destructive/irreversible-action confirmation built on the
//! ModalShell primitive, replacing the previous native blocking confirm
//! chrome so the whole flow stays inside Nexora's dialog system
//! (same behavior: explicit confirm required, cancel path, focus
//! management). The confirm action is the filled destructive style —
//! intensification happens only at the confirm step (NEXORA
//! ADAPTATION), never as idle styling.

import { createPortal } from "react-dom";

import Button from "./Button";
import ModalShell from "./Modal";
import { useStrings } from "../lib/useLocale";

export interface ConfirmDialogProps {
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function ConfirmDialog({
  title,
  body,
  confirmLabel,
  cancelLabel,
  danger = false,
  busy = false,
  error,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useStrings();
  const dialog = (
    <ModalShell title={title} busy={busy} onClose={onCancel}>
      <div className="nex-io-body">
        <p className="nex-io-hint">{body}</p>
        {error && <p className="nex-settings-error" role="alert">{error}</p>}
      </div>
      <div className="nex-dialog-actions">
        <Button variant="quiet" onClick={onCancel} disabled={busy}>
          {cancelLabel ?? t("common.cancel")}
        </Button>
        <Button
          variant={danger ? "destructive" : "primary"}
          filled={danger}
          loading={busy}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </ModalShell>
  );
  return typeof document !== "undefined"
    ? createPortal(dialog, document.body)
    : dialog;
}
