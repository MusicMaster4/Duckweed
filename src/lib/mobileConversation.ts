import type { AgentImageAttachment, AgentItem, UserItem } from "./agents/types";

export interface MobileOutgoingMessage {
  id: string;
  at: number;
  text: string;
  state: string;
  images?: AgentImageAttachment[];
}

/** What the last desktop update says about sends that have no echo yet. */
export interface MobileDesktopState {
  now: number;
  online: boolean;
  working: boolean;
  /** Prompts waiting for the current turn. Older desktops do not report them. */
  queued?: string[];
}

const ECHO_WINDOW_MS = 10_000;
/** Longer than the phone trusts one desktop update, so the chat had time to show the send. */
export const RECEIVED_GRACE_MS = 120_000;
const MIN_TRUNCATED_CHARS = 32;

/** Desktop updates cut very long prompts and end them with an ellipsis. */
function isSameText(sent: string, reported: string): boolean {
  const full = sent.trim();
  const seen = reported.trim();
  if (full === seen) return true;
  if (!seen.endsWith("\u2026")) return false;
  const stem = seen.slice(0, -1);
  return stem.length >= MIN_TRUNCATED_CHARS && full.startsWith(stem);
}

function isDesktopEcho(item: AgentItem, message: MobileOutgoingMessage): item is UserItem {
  if (item.kind !== "user" || !isSameText(message.text, item.text) || item.at < message.at - ECHO_WINDOW_MS) return false;
  const sent = message.images ?? [];
  const echoed = item.images ?? [];
  // Image ids survive the trip to the desktop. Older desktops drop image
  // metadata entirely, so only compare ids when both sides have them.
  if (sent.length === 0 || echoed.length === 0) return true;
  return echoed.some(image => sent.some(local => local.id === image.id));
}

function isQueued(message: MobileOutgoingMessage, desktop: MobileDesktopState): boolean {
  return desktop.queued?.some(text => isSameText(message.text, text)) ?? false;
}

/**
 * Sends that need no more tracking. An echo proves the prompt is in the chat.
 * Slash commands, prompts removed from the queue and prompts from an earlier
 * chat never get one. The desktop only acknowledges what it handled and
 * reports refusals separately, so those are finished after a grace period.
 */
export function settledMobileSends(
  items: AgentItem[],
  messages: MobileOutgoingMessage[],
  desktop: MobileDesktopState,
): string[] {
  return messages.filter(message => {
    if (message.state !== "sent" && message.state !== "received") return false;
    if (items.some(item => isDesktopEcho(item, message))) return true;
    if (message.state !== "received" || !desktop.online || desktop.now - message.at < RECEIVED_GRACE_MS) return false;
    // Without a queue report, a busy agent may still be holding the prompt.
    return desktop.queued ? !isQueued(message, desktop) : !desktop.working;
  }).map(message => message.id);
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
export function mobileDeliveryNotice(
  outgoing: MobileOutgoingMessage[],
  desktop: MobileDesktopState,
): { text: string; failed: boolean } | null {
  const failed = outgoing.filter(message => message.state === "failed");
  const queued = outgoing.filter(message => message.state === "received" && isQueued(message, desktop));
  // Commands add nothing to the chat, and an old receipt is no longer news.
  const pending = outgoing.filter(message => message.state !== "failed" && !queued.includes(message) &&
    (message.state !== "received" ||
      (!message.text.trimStart().startsWith("/") && desktop.now - message.at < RECEIVED_GRACE_MS)));
  if (failed.length > 0) {
    const images = imageCount(failed);
    const subject = images > 1 ? "Images" : images === 1 ? "Image" : "Message";
    return { text: `${subject} not sent. Use Retry message to send ${images > 1 ? "them" : "it"} again.`, failed: true };
  }
  if (pending.length === 0) {
    return queued.length > 0 ? { text: "Queued on desktop until the current turn ends.", failed: false } : null;
  }
  const images = imageCount(pending);
  const noun = images > 1 ? "images" : images === 1 ? "image" : "message";
  const received = pending.every(message => message.state === "received");
  if (received) return { text: `Desktop received your ${noun}. Adding ${images > 1 ? "them" : "it"} to the chat...`, failed: false };
  return { text: images > 0 ? `Sending ${noun} to desktop...` : "Sending to desktop...", failed: false };
}
