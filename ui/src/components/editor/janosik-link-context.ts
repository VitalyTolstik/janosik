import type { MDXEditorMethods } from "@mdxeditor/editor";
import { createContext, type RefObject } from "react";

export const JanosikLinkEditorContext =
  createContext<RefObject<MDXEditorMethods | null> | null>(null);
