// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentDoc } from "@/types/content";
import type { Post } from "@/types/post";
import { ContentEditorCanvas } from "./ContentEditorCanvas";
import { paragraph, post, TYPES } from "./form.fixtures";
import { RichTextEditor } from "./RichTextEditor";

const api = vi.hoisted(() => ({
  getContentTypes: vi.fn(),
  getPost: vi.fn(),
  updatePost: vi.fn(),
  createPost: vi.fn(),
  publishPost: vi.fn(),
  unpublishPost: vi.fn(),
  archivePost: vi.fn(),
  deletePost: vi.fn(),
}));
const router = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock("./api", () => api);
vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));
vi.mock("@/components/shell/NavigationGuard", () => ({
  useBlockNavigation: () => {},
  GuardedLink: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/hooks/useUnsavedChangesWarning", () => ({
  useUnsavedChangesWarning: () => {},
}));
vi.mock("@/components/ui/Toast", () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

type EditorElement = HTMLElement & { editor?: Editor };

function getBodyElement(): EditorElement {
  const el = document.querySelector<EditorElement>('[data-field-target="body"]');
  if (!el) throw new Error("RichTextEditor body element not found");
  return el;
}

async function waitForEditorReady(): Promise<{ element: EditorElement; editor: Editor }> {
  let result: { element: EditorElement; editor: Editor } | null = null;
  await waitFor(() => {
    const element = getBodyElement();
    const editor = element.editor;
    expect(editor).toBeDefined();
    result = { element, editor: editor! };
  });
  return result!;
}

function writeStoredDraft(
  key: string,
  {
    title,
    slug,
    content,
    baseVersion,
  }: { title: string; slug: string; content: ContentDoc; baseVersion: number | null },
) {
  localStorage.setItem(
    key,
    JSON.stringify({
      formatVersion: 1,
      savedAt: Date.now(),
      baseVersion,
      form: {
        type: "news",
        title,
        slug,
        excerpt: "",
        content,
        fields: {},
      },
    }),
  );
}

function stubDomRectsForProseMirror() {
  const emptyRect = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  const emptyRectList = Object.assign([], { item: () => null }) as unknown as DOMRectList;
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = () => emptyRectList;
  }
  if (typeof Range !== "undefined") {
    if (!Range.prototype.getClientRects) {
      Range.prototype.getClientRects = () => emptyRectList;
    }
    if (!Range.prototype.getBoundingClientRect) {
      Range.prototype.getBoundingClientRect = () => emptyRect;
    }
  }
}

describe("RichTextEditor recovery focus and remount", () => {
  beforeEach(() => {
    stubDomRectsForProseMirror();
  });
  afterEach(() => cleanup());

  it("does not autofocus on normal mount, and focuses at the end without scrolling when focusEndOnMount is true", async () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    const { rerender } = render(<RichTextEditor value={paragraph("Initial")} onChange={vi.fn()} />);
    const first = await waitForEditorReady();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(document.activeElement).not.toBe(first.element);

    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    const scrollCommandSpy = vi.spyOn(first.editor.commands, "scrollIntoView");

    rerender(<RichTextEditor key={1} value={paragraph("Recovered body")} onChange={vi.fn()} focusEndOnMount />);
    const restored = await waitForEditorReady();

    expect(restored.element).not.toBe(first.element);
    expect(restored.editor.getText()).toBe("Recovered body");
    expect(restored.editor.state.selection.from).toBe(restored.editor.state.doc.content.size - 1);

    await waitFor(() => {
      expect(document.activeElement).toBe(restored.element);
    });
    expect(focusSpy).toHaveBeenCalled();
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
    expect(scrollCommandSpy).not.toHaveBeenCalled();

    focusSpy.mockRestore();
  });
});

describe("ContentEditorCanvas : recovery draft with real Tiptap editor (Issue #53)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    stubDomRectsForProseMirror();
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockReturnValue({ matches: false } as unknown as MediaQueryList),
    });
    api.getContentTypes.mockResolvedValue(TYPES);
    api.getPost.mockResolvedValue(
      post({
        title: "Initial Server Title",
        slug: "initial-server-title",
        content: paragraph("Initial server body"),
        version: 3,
      }),
    );
  });

  afterEach(() => cleanup());

  it("remounts the editor with recovered body, replaces pre-restore edits, places cursor at end, and saves", async () => {
    const recoveredBody = paragraph("Recovered body content");
    writeStoredDraft("atomity:content-recovery:p1", {
      title: "Recovered Title",
      slug: "recovered-title",
      content: recoveredBody,
      baseVersion: 3,
    });

    const savedResponse: Post = post({
      title: "Recovered Title",
      slug: "recovered-title",
      content: paragraph("Recovered body content and more"),
      version: 4,
    });
    api.updatePost.mockResolvedValue(savedResponse);

    render(<ContentEditorCanvas contentId="p1" />);
    await screen.findByText(/An unsaved recovery draft is available/);

    const initial = await waitForEditorReady();
    expect(initial.editor.getText()).toBe("Initial server body");
    expect(document.activeElement).not.toBe(initial.element);

    // Edit before clicking Restore: must not overwrite the unresolved recovery draft in storage,
    // and must be completely replaced once Restore is clicked.
    act(() => {
      initial.editor.commands.insertContent(" pre-restore");
    });
    expect(initial.editor.getText()).toContain("pre-restore");
    expect(JSON.parse(localStorage.getItem("atomity:content-recovery:p1")!).form.content).toEqual(recoveredBody);

    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    fireEvent.click(screen.getByRole("button", { name: "Restore draft" }));

    expect(screen.queryByText(/An unsaved recovery draft is available/)).toBeNull();
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLTextAreaElement).value).toBe("Recovered Title");

    const restored = await waitForEditorReady();
    expect(restored.element).not.toBe(initial.element);
    expect(restored.editor.getText()).toBe("Recovered body content");
    expect(restored.editor.getText()).not.toContain("pre-restore");
    expect(screen.getByText("3 words")).toBeTruthy();

    await waitFor(() => {
      expect(document.activeElement).toBe(restored.element);
    });
    expect(focusSpy).toHaveBeenCalledWith(expect.objectContaining({ preventScroll: true }));
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    focusSpy.mockRestore();

    // Subsequent typing appends at the end of the restored content and persists to localStorage.
    act(() => {
      restored.editor.commands.insertContent(" and more");
    });
    expect(restored.editor.getText()).toBe("Recovered body content and more");
    expect(screen.getByText("5 words")).toBeTruthy();

    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem("atomity:content-recovery:p1")!);
      expect(stored.form.content).toEqual(paragraph("Recovered body content and more"));
    });

    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));

    await waitFor(() => {
      expect(api.updatePost).toHaveBeenCalledWith(
        "p1",
        expect.objectContaining({
          title: "Recovered Title",
          content: paragraph("Recovered body content and more"),
          version: 3,
        }),
      );
    });

    await waitFor(() => {
      expect(localStorage.getItem("atomity:content-recovery:p1")).toBeNull();
    });
  });

  it("undoes post-restore edits back to the restored content without reverting to pre-restore content", async () => {
    writeStoredDraft("atomity:content-recovery:p1", {
      title: "Recovered Title",
      slug: "recovered-title",
      content: paragraph("Recovered base"),
      baseVersion: 3,
    });

    render(<ContentEditorCanvas contentId="p1" />);
    await screen.findByText(/An unsaved recovery draft is available/);
    const initial = await waitForEditorReady();

    act(() => {
      initial.editor.commands.insertContent(" stale-before-restore");
    });

    fireEvent.click(screen.getByRole("button", { name: "Restore draft" }));
    const restored = await waitForEditorReady();
    expect(restored.editor.getText()).toBe("Recovered base");

    const undoButton = screen.getByRole("button", { name: "Undo (Ctrl+Z)" }) as HTMLButtonElement;
    expect(undoButton.disabled).toBe(true);

    act(() => {
      restored.editor.commands.insertContent(" new-edit");
    });
    expect(restored.editor.getText()).toBe("Recovered base new-edit");
    expect(undoButton.disabled).toBe(false);

    fireEvent.click(undoButton);
    expect(restored.editor.getText()).toBe("Recovered base");
    expect(undoButton.disabled).toBe(true);
  });

  it("restores a recovery draft body on /content/new, allows typing, and creates the post", async () => {
    const recoveredBody = paragraph("New article recovered body");
    writeStoredDraft("atomity:content-recovery:new", {
      title: "New Recovered Article",
      slug: "new-recovered-article",
      content: recoveredBody,
      baseVersion: null,
    });
    api.createPost.mockResolvedValue(
      post({
        id: "created-1",
        title: "New Recovered Article",
        slug: "new-recovered-article",
        content: paragraph("New article recovered body expanded"),
        version: 1,
      }),
    );

    render(<ContentEditorCanvas initialType="news" />);
    await screen.findByText(/An unsaved recovery draft is available/);

    const initial = await waitForEditorReady();
    expect(initial.editor.getText()).toBe("");
    expect(document.activeElement).not.toBe(initial.element);

    fireEvent.click(screen.getByRole("button", { name: "Restore draft" }));

    const restored = await waitForEditorReady();
    expect(restored.editor.getText()).toBe("New article recovered body");

    await waitFor(() => {
      expect(document.activeElement).toBe(restored.element);
    });

    act(() => {
      restored.editor.commands.insertContent(" expanded");
    });
    expect(restored.editor.getText()).toBe("New article recovered body expanded");

    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));

    await waitFor(() => {
      expect(api.createPost).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "news",
          title: "New Recovered Article",
          content: paragraph("New article recovered body expanded"),
        }),
      );
    });

    await waitFor(() => {
      expect(localStorage.getItem("atomity:content-recovery:new")).toBeNull();
    });
    expect(router.replace).toHaveBeenCalledWith("/content/created-1");
  });

  it("leaves editor content and instance untouched when Discard is clicked", async () => {
    writeStoredDraft("atomity:content-recovery:p1", {
      title: "Discard Me",
      slug: "discard-me",
      content: paragraph("Should not appear"),
      baseVersion: 3,
    });

    render(<ContentEditorCanvas contentId="p1" />);
    await screen.findByText(/An unsaved recovery draft is available/);

    const initial = await waitForEditorReady();
    expect(initial.editor.getText()).toBe("Initial server body");

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(screen.queryByText(/An unsaved recovery draft is available/)).toBeNull();
    expect(localStorage.getItem("atomity:content-recovery:p1")).toBeNull();
    expect(getBodyElement()).toBe(initial.element);
    expect(initial.editor.getText()).toBe("Initial server body");
    expect(document.activeElement).not.toBe(initial.element);
  });
});
