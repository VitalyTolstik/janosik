import { afterEach, expect, it, vi } from "vitest";
import { electPersonalReader } from "./personal-stream-election";

function tab() {
  vi.useFakeTimers();
  const channel = Object.assign(new EventTarget(), {
    name: "test",
    onmessage: null,
    onmessageerror: null,
    postMessage: vi.fn(),
    close: vi.fn(),
  });
  const lifetime = new AbortController();
  const setReader = vi.fn();
  electPersonalReader(channel, lifetime.signal, setReader);
  return {
    send: (data: string) =>
      channel.dispatchEvent(new MessageEvent("message", { data })),
    post: channel.postMessage,
    stop: () => lifetime.abort(),
    setReader,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("follows the existing reader, then takes over if its process disappears", () => {
  const viewer = tab();
  try {
    expect(viewer.post).toHaveBeenCalledWith("discover");
    viewer.send("reader:19-41");
    vi.advanceTimersByTime(10_000);
    viewer.send("reader:19-41");
    viewer.send("left:0-0");
    viewer.send("refresh");
    vi.advanceTimersByTime(14_999);
    expect(viewer.setReader).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(viewer.setReader).toHaveBeenCalledExactlyOnceWith(true);
    viewer.send("discover");
    expect(viewer.post).toHaveBeenLastCalledWith(
      expect.stringMatching(/^reader:/),
    );
  } finally {
    viewer.stop();
  }
  expect(viewer.setReader).toHaveBeenLastCalledWith(false);
  expect(viewer.post).toHaveBeenLastCalledWith(expect.stringMatching(/^left:/));
  expect(vi.getTimerCount()).toBe(0);
});

it("resolves simultaneous readers, responds to a handoff and yields while cached", () => {
  const viewer = tab();
  try {
    vi.advanceTimersByTime(300);
    const self = viewer.post.mock.lastCall?.[0] as string;
    viewer.send("reader:9999999999-1");
    expect(viewer.post).toHaveBeenLastCalledWith(self);
    viewer.send("reader:0-0");
    expect(viewer.setReader.mock.calls).toEqual([[true], [false]]);
    viewer.send("left:0-0");
    vi.advanceTimersByTime(300);
    expect(viewer.setReader).toHaveBeenLastCalledWith(true);
    window.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(60_000);
    expect(viewer.setReader).toHaveBeenLastCalledWith(false);
    window.dispatchEvent(new Event("pageshow"));
    vi.advanceTimersByTime(300);
    expect(viewer.setReader).toHaveBeenLastCalledWith(true);
  } finally {
    viewer.stop();
  }
  expect(vi.getTimerCount()).toBe(0);
});
