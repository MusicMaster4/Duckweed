import type { AgentImageAttachment, AgentItem, UserItem } from "./agents/types";

export interface MobileOutgoingMessage {
  id: string;
  at: number;
  text: string;
  state: string;
  images?: AgentImageAttachment[];
}

const ECHO_WINDOW_MS = 10_000;

function isDesktopEcho(item: AgentItem, message: MobileOutgoingMessage): item is UserItem {
  if (item.kind !== "user" || item.text.trim() !== message.text.trim() || item.at < message.at - ECHO_WINDOW_MS) return false;
  const sent = message.images ?? [];
  const echoed = item.images ?? [];
  // Image ids survive the trip to the desktop. Older desktops drop image
  // metadata entirely, so only compare ids when both sides have them.
  if (sent.length === 0 || echoed.length === 0) return true;
  return echoed.some(image => sent.some(local => local.id === image.id));
}

/** Fill desktop image metadata with the copy this phone kept when it sent the image. */
function withLocalImages(item: AgentItem, local: ReadonlyMap<string, AgentImageAttachment>): AgentItem {
  if (item.kind !== "user" || !item.images?.some(image => !image.dataUrl && local.has(image.id))) return item;
  return {
    ...item,
    images: item.images.map(image => {
      if (image.dataUrl) return image;
      const copy = local.get(image.id);
      return copy ? { ...image, dataUrl: copy.dataUrl, thumbnailDataUrl: copy.thumbnailDataUrl } : image;
    }),
  };
}

/** Place local sends in the transcript while waiting for the desktop echo. */
export function mobileConversationTimeline(
  items: AgentItem[],
  messages: MobileOutgoingMessage[],
  localImages: AgentImageAttachment[] = [],
) {
  const outgoing = messages.filter(message =>
    message.state === "failed" || !items.some(item => isDesktopEcho(item, message)));
  const local = new Map<string, AgentImageAttachment>();
  for (const image of localImages) if (image.dataUrl) local.set(image.id, image);
  for (const message of messages) {
    for (const image of message.images ?? []) if (image.dataUrl) local.set(image.id, image);
  }
  const visibleItems: AgentItem[] = [
    ...(local.size > 0 ? items.map(item => withLocalImages(item, local)) : items),
    ...outgoing.map(message => ({
      kind: "user" as const,
      id: message.id,
      at: message.at,
      text: message.text,
      ...(message.images?.length ? { images: message.images } : {}),
    })),
  ];
  // A response may reach the phone before its user-message confirmation. Local
  // sends must retain their chronological position instead of following it.
  // Prefer the prompt when both clocks resolve to the same millisecond.
  visibleItems.sort((a, b) => a.at - b.at || Number(b.kind === "user") - Number(a.kind === "user"));
  return { visibleItems, outgoing };
}

function imageCount(messages: MobileOutgoingMessage[]): number {
  return messages.reduce((total, message) => total + (message.images?.length ?? 0), 0);
}

/** One status line for local sends the desktop has not confirmed yet. */
export function mobileDeliveryNotice(outgoing: MobileOutgoingMessage[]): { text: string; failed: boolean } | null {
  const failed = outgoing.filter(message => message.state === "failed");
  const pending = outgoing.filter(message => message.state !== "failed");
  if (failed.length > 0) {
    const images = imageCount(failed);
    const subject = images > 1 ? "Images" : images === 1 ? "Image" : "Message";
    return { text: `${subject} not sent. Use Retry message to send ${images > 1 ? "them" : "it"} again.`, failed: true };
  }
  if (pending.length === 0) return null;
  const images = imageCount(pending);
  const noun = images > 1 ? "images" : images === 1 ? "image" : "message";
  const received = pending.every(message => message.state === "received");
  if (received) return { text: `Desktop received your ${noun}. Adding ${images > 1 ? "them" : "it"} to the chat...`, failed: false };
  return { text: images > 0 ? `Sending ${noun} to desktop...` : "Sending to desktop...", failed: false };
}
