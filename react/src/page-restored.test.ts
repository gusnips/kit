// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePageRestored } from "./page-restored.ts";

// A button left busy because the browser was leaving stayed busy for good when the person pressed
// Back: the browser restored the page with its React state frozen. The callback has to run on that
// restore, and only on that one, because `pageshow` fires on every normal load too.

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const roots = new Set<Root>();

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots.clear();
  vi.restoreAllMocks();
});

function Probe({ onRestored }: { onRestored: () => void }) {
  usePageRestored(onRestored);
  return null;
}

function mount(onRestored: () => void) {
  const root = createRoot(document.createElement("div"));
  roots.add(root);
  const render = (next: () => void) =>
    act(() => root.render(createElement(Probe, { onRestored: next })));
  render(onRestored);
  return { render, unmount: () => act(() => root.unmount()) };
}

function pageshow(persisted: boolean) {
  act(() => {
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  });
}

describe("usePageRestored", () => {
  it("runs each time the page comes back from the back/forward cache", () => {
    const onRestored = vi.fn();
    mount(onRestored);
    expect(onRestored).not.toHaveBeenCalled();
    pageshow(true);
    pageshow(true);
    expect(onRestored).toHaveBeenCalledTimes(2);
  });

  it("does not run on a normal load", () => {
    const onRestored = vi.fn();
    mount(onRestored);
    pageshow(false);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it("runs the latest inline callback without listening again on every render", () => {
    const listen = vi.spyOn(window, "addEventListener");
    const first = vi.fn();
    const second = vi.fn();
    const { render } = mount(() => first());
    render(() => second());
    pageshow(true);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(listen.mock.calls.filter(([type]) => type === "pageshow")).toHaveLength(1);
  });

  it("stops listening when the component unmounts", () => {
    const onRestored = vi.fn();
    const { unmount } = mount(onRestored);
    unmount();
    pageshow(true);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it("renders where there is no window", () => {
    const browser = window;
    vi.stubGlobal("window", undefined);
    try {
      expect(renderToString(createElement(Probe, { onRestored: () => {} }))).toBe("");
    } finally {
      vi.stubGlobal("window", browser);
    }
  });
});
