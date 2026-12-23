import { describe, expect, test } from "bun:test";
import { mobileConversationTimeline, mobileDeliveryNotice, type MobileOutgoingMessage } from "./mobileConversation";
import type { AgentImageAttachment, AgentItem, UserItem } from "./agents/types";

const send = (id: string, at: number, text = id): MobileOutgoingMessage => ({ id, at, text, state: "sent" });
const answer = (id: string, at: number, streaming = false): AgentItem => ({ kind: "assistant", id, at, text: id, streaming });
const ids = (items: AgentItem[]) => items.map(item => item.id);

describe("mobile conversation order", () => {
  test("keeps local sends before responses received ahead of desktop confirmation", () => {
    const items: AgentItem[] = [answer("previous", 100), answer("reply", 300, true)];
    const outgoing = [send("prompt", 200)];
    const result = mobileConversationTimeline(items, outgoing);
    expect(ids(result.visibleItems)).toEqual(["previous", "prompt", "reply"]);
    expect(result.outgoing).toEqual(outgoing);
    expect(ids(items)).toEqual(["previous", "reply"]);
  });

  test("interleaves multiple sends with streaming and completed responses", () => {
    const outgoing = [send("first", 200), send("second", 400)];
    for (const streaming of [true, false]) {
      const result = mobileConversationTimeline([answer("reply-1", 300), answer("reply-2", 500, streaming)], outgoing);
      expect(ids(result.visibleItems)).toEqual(["first", "reply-1", "second", "reply-2"]);
    }
  });

  test("replaces a local send with its desktop echo without moving it below the answer", () => {
    const outgoing = [send("local", 20_000, "Hello")];
    const items: AgentItem[] = [
      { kind: "user", id: "desktop", at: 20_100, text: "Hello" },
      answer("reply", 20_200),
    ];
    const result = mobileConversationTimeline(items, outgoing);
    expect(ids(result.visibleItems)).toEqual(["desktop", "reply"]);
    expect(result.outgoing).toEqual([]);
  });

  test("places a prompt before a reply with the same timestamp and retains activity order", () => {
    const items: AgentItem[] = [
      { kind: "thinking", id: "thinking", at: 200, text: "Checking", streaming: false },
      answer("reply", 200),
    ];
    expect(ids(mobileConversationTimeline(items, [send("prompt", 200)]).visibleItems))
      .toEqual(["prompt", "thinking", "reply"]);
  });

  test("retains failed sends even when a different turn has the same prompt", () => {
    const failed = { ...send("failed", 100, "Continue"), state: "failed" };
    const result = mobileConversationTimeline([{ kind: "user", id: "accepted", at: 100, text: "Continue" }], [failed]);
    expect(ids(result.visibleItems)).toEqual(["accepted", "failed"]);
    expect(result.outgoing).toEqual([failed]);
  });

  test("keeps failed sends in chronological position for retry", () => {
    const message = { ...send("failed", 100), state: "failed" };
    const result = mobileConversationTimeline([answer("reply", 200)], [message]);
    expect(ids(result.visibleItems)).toEqual(["failed", "reply"]);
    expect(result.outgoing[0].state).toBe("failed");
  });

  test("shows the image on a local send while it waits for the desktop", () => {
    const image = photo("img-1", "data:image/jpeg;base64,AAAA");
    const result = mobileConversationTimeline([], [{ ...send("local", 100, ""), images: [image] }]);
    expect((result.visibleItems[0] as UserItem).images).toEqual([image]);
  });

  test("fills the desktop echo with the image this phone sent", () => {
    const local = photo("img-1", "data:image/jpeg;base64,AAAA");
    const items: AgentItem[] = [{ kind: "user", id: "desktop", at: 100, text: "", images: [photo("img-1", "")] }];
    const pending = mobileConversationTimeline(items, [{ ...send("local", 100, ""), images: [local] }]);
    expect(pending.outgoing).toEqual([]);
    expect((pending.visibleItems[0] as UserItem).images?.[0].dataUrl).toBe(local.dataUrl);
    const delivered = mobileConversationTimeline(items, [], [local]);
    expect(ids(delivered.visibleItems)).toEqual(["desktop"]);
    expect((delivered.visibleItems[0] as UserItem).images?.[0].dataUrl).toBe(local.dataUrl);
  });

  test("keeps desktop images without a local copy as placeholders", () => {
    const items: AgentItem[] = [{ kind: "user", id: "desktop", at: 100, text: "Look", images: [photo("desk", "")] }];
    const result = mobileConversationTimeline(items, [], [photo("other", "data:image/jpeg;base64,AAAA")]);
    expect(result.visibleItems[0]).toBe(items[0]);
  });

  test("does not treat an earlier image-only prompt as the echo of a different image", () => {
    const items: AgentItem[] = [{ kind: "user", id: "earlier", at: 100, text: "", images: [photo("old", "")] }];
    const message = { ...send("local", 105, ""), images: [photo("new", "data:image/jpeg;base64,AAAA")] };
    expect(mobileConversationTimeline(items, [message]).outgoing).toEqual([message]);
  });

  test("describes image delivery and failures", () => {
    const image = [photo("img", "data:image/jpeg;base64,AAAA")];
    expect(mobileDeliveryNotice([])).toBeNull();
    expect(mobileDeliveryNotice([{ ...send("a", 1), images: image }])?.text).toBe("Sending image to desktop...");
    expect(mobileDeliveryNotice([{ ...send("a", 1), state: "received" }])?.text).toContain("Desktop received your message");
    expect(mobileDeliveryNotice([{ ...send("a", 1), state: "failed", images: image }]))
      .toEqual({ text: "Image not sent. Use Retry message to send it again.", failed: true });
    const several = [...image, photo("second", "data:image/jpeg;base64,BBBB")];
    expect(mobileDeliveryNotice([{ ...send("a", 1), images: several }])?.text).toBe("Sending images to desktop...");
    expect(mobileDeliveryNotice([{ ...send("a", 1), state: "failed", images: several }])?.text)
      .toBe("Images not sent. Use Retry message to send them again.");
  });
});

function photo(id: string, dataUrl: string): AgentImageAttachment {
  return { id, name: `${id}.jpg`, mimeType: "image/jpeg", dataUrl, size: 3 };
}
