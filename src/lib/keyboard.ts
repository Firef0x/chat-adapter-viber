import { ValidationError } from "@chat-adapter/shared";
import type { CardChild, CardElement } from "chat";

import type { ViberButton, ViberKeyboard, ViberRichMedia } from "../types.js";
import { cardToPlainText } from "./card-to-text.js";
import { assertHttpUrl } from "./messages.js";
import { ADAPTER_NAME } from "./thread-id.js";

/** A keyboard holds at most this many rows, and each button here takes one. */
const MAX_KEYBOARD_ROWS = 24;

type ActionChild = Extract<CardChild, { type: "actions" }>["children"][number];

/**
 * Escape text for a button.
 *
 * Viber reads button text as a small subset of HTML, so a label such as
 * `A < B` or `Tom & Jerry` would otherwise lose characters or be read as a
 * tag.
 */
export function escapeButtonText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Gather every action, including those nested inside sections. */
function collectActions(children: CardChild[]): ActionChild[] {
  const actions: ActionChild[] = [];
  for (const child of children) {
    if (child.type === "actions") {
      actions.push(...child.children);
    } else if (child.type === "section") {
      actions.push(...collectActions(child.children));
    }
  }
  return actions;
}

/** The card with every action removed, sections included. */
function stripActions(children: CardChild[]): CardChild[] {
  const kept: CardChild[] = [];
  for (const child of children) {
    if (child.type === "actions") {
      continue;
    }
    kept.push(
      child.type === "section" ? { ...child, children: stripActions(child.children) } : child,
    );
  }
  return kept;
}

function replyButton(label: string, body: string): ViberButton {
  return {
    Columns: 6,
    Rows: 1,
    ActionType: "reply",
    // What the bot receives as the user's message when the button is tapped.
    ActionBody: body,
    Text: escapeButtonText(label),
  };
}

function actionButtons(action: ActionChild): ViberButton[] | null {
  switch (action.type) {
    case "button": {
      if (action.disabled) {
        // Viber cannot show a disabled state, and offering a choice the user
        // cannot take is worse than not listing it.
        return [];
      }
      if (typeof action.label !== "string" || !action.label) {
        return null;
      }
      return [replyButton(action.label, action.value || action.id || action.label)];
    }
    case "link-button": {
      if (typeof action.label !== "string" || !action.label || !/^https?:\/\//i.test(action.url)) {
        return null;
      }
      return [
        {
          Columns: 6,
          Rows: 1,
          ActionType: "open-url",
          ActionBody: action.url,
          Text: escapeButtonText(action.label),
          // Silent keeps the tap out of the chat window. Viber still sends
          // the URL to the bot as a message, which reaches the host.
          Silent: true,
        },
      ];
    }
    default:
      // A select or radio group has a prompt of its own that a flat row of
      // buttons cannot carry, so such a card is sent as text.
      return null;
  }
}

/**
 * Split a card into a message body and a Viber keyboard for its buttons.
 *
 * Returns `null` when the card has nothing a keyboard can express, or more
 * than one can hold; the caller then sends the card flattened to text, which
 * can carry anything. A tap on a reply button reaches the bot as an
 * ordinary message whose text is the button's `value`, or else its `id`, or
 * else its label. A tap on a link button arrives as a message holding the
 * URL.
 */
export function cardToKeyboard(
  card: CardElement,
): { text: string; keyboard: ViberKeyboard } | null {
  const actions = collectActions(card.children ?? []);
  if (actions.length === 0) {
    return null;
  }

  const buttons: ViberButton[] = [];
  for (const action of actions) {
    const built = actionButtons(action);
    if (built === null) {
      return null;
    }
    buttons.push(...built);
  }
  if (buttons.length === 0 || buttons.length > MAX_KEYBOARD_ROWS) {
    return null;
  }

  const text = cardToPlainText({ ...card, children: stripActions(card.children ?? []) });
  if (!text.trim()) {
    // A keyboard needs a message to hang from, and a card that is only
    // buttons has no words to make one.
    return null;
  }
  return { text, keyboard: { Type: "keyboard", DefaultHeight: false, Buttons: buttons } };
}

/** One card of a carousel. */
export interface ViberCarouselItem {
  title: string;
  /** A line or two under the title. */
  text?: string;
  /** JPEG or PNG, at most 500 KB. */
  imageUrl?: string;
  /** Up to three. */
  buttons?: ViberCarouselButton[];
}

export type ViberCarouselButton = { label: string; reply: string } | { label: string; url: string };

const IMAGE_ROWS = 3;
const MAX_CAROUSEL_ITEMS = 6;
const MAX_CARD_ROWS = 7;
const MAX_CARD_BUTTONS = 3;

function carouselCard(item: ViberCarouselItem, index: number): ViberButton[] {
  const fail = (message: string): never => {
    throw new ValidationError(ADAPTER_NAME, `Carousel item ${index + 1}: ${message}`);
  };
  const title = typeof item?.title === "string" ? item.title.trim() : "";
  if (!title) {
    fail("a title is required.");
  }
  const buttons = item.buttons ?? [];
  if (buttons.length > MAX_CARD_BUTTONS) {
    fail(`at most ${MAX_CARD_BUTTONS} buttons fit on a card; got ${buttons.length}.`);
  }

  const card: ViberButton[] = [];
  if (item.imageUrl) {
    card.push({
      Columns: 6,
      Rows: IMAGE_ROWS,
      ActionType: "none",
      Image: assertHttpUrl(item.imageUrl, `Carousel item ${index + 1}'s image`),
    });
  }
  const body = item.text?.trim()
    ? `<b>${escapeButtonText(title)}</b><br>${escapeButtonText(item.text.trim())}`
    : `<b>${escapeButtonText(title)}</b>`;
  card.push({
    Columns: 6,
    Rows: item.text?.trim() ? 2 : 1,
    ActionType: "none",
    Text: body,
    TextHAlign: "left",
    TextVAlign: "middle",
  });
  for (const button of buttons) {
    const label = typeof button?.label === "string" ? button.label.trim() : "";
    if (!label) {
      fail("every button needs a label.");
    }
    if ("url" in button) {
      card.push({
        Columns: 6,
        Rows: 1,
        ActionType: "open-url",
        ActionBody: assertHttpUrl(button.url, `Carousel item ${index + 1}'s button URL`),
        Text: escapeButtonText(label),
        // As on a keyboard: kept out of the chat window, still sent to the
        // bot as a message holding the URL.
        Silent: true,
      });
    } else {
      const reply = typeof button.reply === "string" ? button.reply : "";
      if (!reply) {
        fail(`the button "${label}" needs a reply or a url.`);
      }
      card.push(replyButton(label, reply));
    }
  }
  return card;
}

const rowsOf = (card: ViberButton[]) => card.reduce((sum, button) => sum + (button.Rows ?? 1), 0);

/**
 * Lay simple cards out as a Viber carousel.
 *
 * Viber has no card object: a carousel is one flat list of buttons that it
 * cuts into cards every `ButtonsGroupRows` rows. So every card must take
 * exactly that many rows, and a shorter one is padded with a blank cell —
 * otherwise the next card's picture would slide up into this one.
 */
export function buildCarousel(items: ViberCarouselItem[]): ViberRichMedia {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ValidationError(ADAPTER_NAME, "A carousel needs at least one item.");
  }
  if (items.length > MAX_CAROUSEL_ITEMS) {
    throw new ValidationError(
      ADAPTER_NAME,
      `A carousel holds at most ${MAX_CAROUSEL_ITEMS} items; got ${items.length}.`,
    );
  }

  const cards = items.map(carouselCard);
  const rows = Math.max(...cards.map(rowsOf));
  if (rows > MAX_CARD_ROWS) {
    throw new ValidationError(
      ADAPTER_NAME,
      `A carousel card is at most ${MAX_CARD_ROWS} rows tall; the tallest here needs ${rows}. Drop a button or the text.`,
    );
  }

  const buttons: ViberButton[] = [];
  for (const card of cards) {
    buttons.push(...card);
    const missing = rows - rowsOf(card);
    if (missing > 0) {
      buttons.push({ Columns: 6, Rows: missing, ActionType: "none" });
    }
  }
  return { Type: "rich_media", ButtonsGroupColumns: 6, ButtonsGroupRows: rows, Buttons: buttons };
}
