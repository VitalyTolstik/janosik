import type { ComponentType } from "react";

export interface DescriptionEditorMockProps {
  value: string;
  onChange?: (markdown: string) => void;
  readOnly?: boolean;
  ariaLabel?: string;
  maxLength?: number;
  className?: string;
  contentClassName?: string;
  placeholder?: string;
  attachmentHandling?: "authenticated" | "none";
  testId?: string;
}

/**
 * Board-level tests drive the epic form with a plain textarea: Lexical's
 * contenteditable cannot be typed into reliably in jsdom (the same reason
 * CardDialog tests mock it). Read-only surfaces delegate to the real
 * component so markdown rendering stays covered end to end.
 */
export function createDescriptionEditorMock(
  Actual: ComponentType<DescriptionEditorMockProps>,
): ComponentType<DescriptionEditorMockProps> {
  function MockDescriptionEditor(props: DescriptionEditorMockProps) {
    if (props.readOnly) return <Actual {...props} />;
    return (
      <textarea
        aria-label={props.ariaLabel ?? "editable markdown"}
        data-testid={props.testId}
        value={props.value}
        maxLength={props.maxLength}
        placeholder={props.placeholder}
        onChange={(event) => props.onChange?.(event.target.value)}
      />
    );
  }
  MockDescriptionEditor.displayName = "MockDescriptionEditor";
  return MockDescriptionEditor;
}
