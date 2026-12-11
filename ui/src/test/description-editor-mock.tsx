import {
  forwardRef,
  useImperativeHandle,
  useRef,
  type ComponentType,
} from "react";
import type { DescriptionEditorHandle } from "@/components/editor/DescriptionEditor";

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
) {
  const MockDescriptionEditor = forwardRef<
    DescriptionEditorHandle,
    DescriptionEditorMockProps
  >(function MockDescriptionEditor(props, ref) {
    const input = useRef<HTMLTextAreaElement>(null);
    useImperativeHandle(
      ref,
      () => ({
        focus: () => input.current?.focus(),
        insertMarkdown: (markdown) => {
          if (input.current === null) return;
          const { selectionStart, selectionEnd } = input.current;
          props.onChange?.(
            props.value.slice(0, selectionStart) +
              markdown +
              props.value.slice(selectionEnd),
          );
        },
      }),
      [props],
    );
    if (props.readOnly) return <Actual {...props} />;
    return (
      <textarea
        ref={input}
        aria-label={props.ariaLabel ?? "editable markdown"}
        data-testid={props.testId}
        value={props.value}
        maxLength={props.maxLength}
        placeholder={props.placeholder}
        onChange={(event) => props.onChange?.(event.target.value)}
      />
    );
  });
  MockDescriptionEditor.displayName = "MockDescriptionEditor";
  return MockDescriptionEditor;
}
