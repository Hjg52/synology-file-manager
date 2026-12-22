import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileItem } from "../api/client";
import { SlideshowDialog } from "./SlideshowDialog";
import { Viewer } from "./Viewer";

const file = (name: string): FileItem => ({ name, path: `/m/${name}`, ref: `ref-${name}`, isDir: false });
const [a, clip, b] = [file("a.jpg"), file("clip.mp4"), file("b.jpg")];
let play: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  play = vi.fn(() => Promise.resolve());
  Object.assign(HTMLMediaElement.prototype, { play, pause: vi.fn(), load: vi.fn() });
});
afterEach(() => void vi.useRealTimers());

const showing = () => screen.getByRole("dialog").getAttribute("aria-label");
const video = () => document.querySelector("video")!;
const loaded = () => fireEvent.load(document.querySelector("img")!);
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const start = (items: FileItem[], loop: boolean) => render(<Viewer items={items} startPath={items[0]!.path} show={{ loop }} onClose={() => undefined} />);

describe("slideshow of picked items", () => {
  it("starts by itself, plays videos to the end, and stops on the last item", async () => {
    start([a, clip, b], false);
    expect(showing()).toBe("Viewing a.jpg");
    loaded();
    await wait(5000);
    expect(showing()).toBe("Viewing clip.mp4");
    expect(video().getAttribute("src")).toContain("ref-clip.mp4");
    await wait(60_000);
    expect(showing()).toBe("Viewing clip.mp4");
    loaded(); // the picture waiting behind the video
    fireEvent.ended(video());
    expect(showing()).toBe("Viewing b.jpg");
    expect(video().hasAttribute("src")).toBe(false); // no longer streaming
    await wait(20_000);
    expect(showing()).toBe("Viewing b.jpg");
    expect(screen.getByRole("button", { name: "Slideshow" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Slideshow" }));
    expect(showing()).toBe("Viewing a.jpg");
  });

  it("starts over with Loop, without repeating a single video or changing the folder viewer's own loop", async () => {
    start([a, clip], true);
    loaded();
    await wait(5000);
    expect(video().loop).toBe(false);
    fireEvent.ended(video());
    expect(showing()).toBe("Viewing a.jpg");
    expect(localStorage.getItem("viewer.loop")).toBeNull();
  });

  it("gets the next picture ready and then shows that same one, without an animation", async () => {
    start([a, b, file("c.jpg")], false);
    loaded();
    const waiting = document.querySelectorAll("img")[1]!;
    expect(waiting.src).toContain("ref-b.jpg");
    await wait(5000);
    expect(showing()).toBe("Viewing a.jpg"); // b hasn't arrived yet: no blank screen
    fireEvent.load(waiting);
    await wait(0);
    expect(showing()).toBe("Viewing b.jpg");
    expect(document.querySelector("img")).toBe(waiting);
    expect(waiting.className).not.toMatch(/reveal|opacity-0/);
  });

  it("never animates a picture of a slideshow, not even when the show ends on it", async () => {
    start([a, b], false);
    const reveals = () => document.querySelectorAll("img[class*=reveal]").length;
    document.querySelectorAll("img").forEach((i) => fireEvent.load(i));
    await wait(5000);
    expect([showing(), reveals()]).toEqual(["Viewing b.jpg", 0]);
    await wait(5000);
    expect(screen.getByRole("button", { name: "Slideshow" }).getAttribute("aria-pressed")).toBe("false");
    expect(reveals()).toBe(0);
  });

  it("gives up waiting for a next picture that never arrives", async () => {
    start([a, b], false);
    loaded();
    await wait(5000);
    expect(showing()).toBe("Viewing a.jpg");
    await wait(10_000);
    expect(showing()).toBe("Viewing b.jpg");
  });

  it("loads the next video in a second player near the end of the first, then starts it there", async () => {
    start([clip, file("two.mp4"), file("three.mp4")], false);
    const [one, two] = document.querySelectorAll("video") as unknown as HTMLVideoElement[];
    // Both were asked to play during the opening tap, which is what allows sound later.
    expect(play.mock.instances.slice(0, 2)).toEqual([one, two]);
    fireEvent.loadedData(one!);
    expect(two!.hasAttribute("src")).toBe(false);
    Object.defineProperty(one, "duration", { value: 60, configurable: true });
    one!.currentTime = 45;
    fireEvent.timeUpdate(one!);
    expect(two!.src).toContain("ref-two.mp4");
    expect(two!.hidden).toBe(true);
    const plays = play.mock.instances.length;
    fireEvent.ended(one!);
    expect(showing()).toBe("Viewing two.mp4");
    expect([one!.hidden, two!.hidden]).toEqual([true, false]);
    expect(play.mock.instances.slice(plays)).toEqual([two]);
    expect(one!.hasAttribute("src")).toBe(false);
  });

  it("plays silently, with a way to turn sound on, when the browser refuses sound", async () => {
    play.mockImplementation(function (this: HTMLVideoElement) {
      return this.muted ? Promise.resolve() : Promise.reject(new DOMException("no", "NotAllowedError"));
    });
    start([clip, a], false);
    await wait(0);
    expect(video().muted).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Turn on sound" }));
    expect(video().muted).toBe(false);
  });

  it("passes over a file that can't be shown", async () => {
    start([clip, a], false);
    fireEvent.error(video());
    expect(screen.getByRole("alert")).toBeTruthy();
    loaded();
    await wait(5000);
    expect(showing()).toBe("Viewing a.jpg");
  });

  it("does not restart a video when the folder refreshes behind it", () => {
    const { rerender } = render(<Viewer items={[clip, a]} startPath={clip.path} onClose={() => undefined} />);
    rerender(<Viewer items={[{ ...clip, ref: "new-ref" }, a]} startPath={clip.path} onClose={() => undefined} />);
    expect(video().getAttribute("src")).toContain("ref-clip.mp4");
  });
});

it("the start dialog counts what will play and remembers the loop choice", () => {
  const onStart = vi.fn();
  render(<SlideshowDialog items={[a, clip, b]} skipped={1} onStart={onStart} onClose={() => undefined} />);
  expect(screen.getByText(/2 photos and 1 video, in the order of the list.*1 other item you selected will be left out/)).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(onStart).toHaveBeenCalledWith(true);
  expect(localStorage.getItem("slideshow.loop")).toBe("1");
});
