import type { ReactElement } from "react";
import {
  DecoratorNode,
  type DOMConversionMap,
  type DOMExportOutput,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { useLexicalNodeSelection } from "@lexical/react/useLexicalNodeSelection";
import {
  BranchIcon,
  CodeIcon,
  FileTextIcon,
  FolderIcon,
  PaperclipIcon,
  SlidersIcon,
} from "../../icons";
import Tooltip from "../../Tooltip";
import type { TokenIconName, TokenPayload } from "./types";

export type SerializedTokenNode = Spread<
  {
    payload: TokenPayload;
  },
  SerializedLexicalNode
>;

function renderTokenIcon(icon: TokenIconName): ReactElement {
  switch (icon) {
    case "file":
      return <FileTextIcon size={16} className="nex-composer-token-icon" />;
    case "folder":
    case "workspace":
      return <FolderIcon size={16} className="nex-composer-token-icon" />;
    case "diff":
      return <BranchIcon size={16} className="nex-composer-token-icon" />;
    case "symbol":
      return <CodeIcon size={16} className="nex-composer-token-icon" />;
    case "attachment":
      return <PaperclipIcon size={16} className="nex-composer-token-icon" />;
    case "skill":
    default:
      return <SlidersIcon size={16} className="nex-composer-token-icon" />;
  }
}

function TokenChipView({
  nodeKey,
  payload,
}: {
  nodeKey: NodeKey;
  payload: TokenPayload;
}): ReactElement {
  const [editor] = useLexicalComposerContext();
  const [isSelected, setSelected, clearSelection] =
    useLexicalNodeSelection(nodeKey);

  const chip = (
    <span
      className={
        "nex-composer-token" + (isSelected ? " is-selected" : "")
      }
      data-composer-token={payload.kind}
      data-token-icon={payload.icon}
      data-token-id={payload.id}
      data-token-canonical={payload.canonical}
      contentEditable={false}
      onMouseDown={(event) => {
        if (!editor.isEditable()) return;
        event.preventDefault();
        editor.getRootElement()?.focus({ preventScroll: true });
        clearSelection();
        setSelected(true);
      }}
    >
      <span className="nex-composer-token-icon-slot" aria-hidden="true">
        {renderTokenIcon(payload.icon)}
      </span>
      <span className="nex-composer-token-label">{payload.label}</span>
    </span>
  );

  if (payload.kind === "skill") {
    return (
      <Tooltip
        portal
        side="top"
        align="start"
        delayMs={0}
        label={payload.label}
        content={
          <div
            className="nex-token-preview"
            onMouseDown={(event) => event.preventDefault()}
          >
            <span className="nex-token-preview-title">{payload.label}</span>
            {payload.description && (
              <p className="nex-token-preview-body">{payload.description}</p>
            )}
          </div>
        }
      >
        {chip}
      </Tooltip>
    );
  }

  return (
    <Tooltip portal side="top" delayMs={0} label={payload.canonical}>
      {chip}
    </Tooltip>
  );
}

export class TokenNode extends DecoratorNode<ReactElement> {
  __payload: TokenPayload;

  static getType(): string {
    return "composer-token";
  }

  static clone(node: TokenNode): TokenNode {
    return new TokenNode({ ...node.__payload }, node.__key);
  }

  static importJSON(serializedNode: SerializedTokenNode): TokenNode {
    return $createTokenNode(serializedNode.payload);
  }

  static importDOM(): DOMConversionMap | null {
    return null;
  }

  constructor(payload: TokenPayload, key?: NodeKey) {
    super(key);
    this.__payload = payload;
  }

  exportJSON(): SerializedTokenNode {
    return {
      ...super.exportJSON(),
      type: "composer-token",
      version: 1,
      payload: { ...this.__payload },
    };
  }

  exportDOM(): DOMExportOutput {
    const span = document.createElement("span");
    span.textContent = this.__payload.canonical;
    return { element: span };
  }

  createDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "nex-composer-token-host";
    span.dataset.composerTokenHost = this.__payload.kind;
    return span;
  }

  updateDOM(): boolean {
    return false;
  }

  isInline(): boolean {
    return true;
  }

  isKeyboardSelectable(): boolean {
    return true;
  }

  isIsolated(): boolean {
    return false;
  }

  getPayload(): TokenPayload {
    return this.getLatest().__payload;
  }

  getTextContent(): string {
    return this.getLatest().__payload.canonical;
  }

  decorate(): ReactElement {
    return <TokenChipView nodeKey={this.__key} payload={this.__payload} />;
  }
}

export function $createTokenNode(payload: TokenPayload): TokenNode {
  return new TokenNode(payload);
}

export function $isTokenNode(
  node: LexicalNode | null | undefined
): node is TokenNode {
  return node instanceof TokenNode;
}
