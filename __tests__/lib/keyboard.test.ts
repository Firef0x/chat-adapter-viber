import { ValidationError } from "@chat-adapter/shared";
import type { CardElement } from "chat";
import { describe, expect, it } from "vitest";

import { buildCarousel, cardToKeyboard, escapeButtonText } from "../../src/lib/keyboard.js";

function card(overrides: Partial<CardElement> = {}): CardElement {
  return { type: "card", children: [], ...overrides };
}

const actions = (...children: unknown[]) => ({ type: "actions", children });

describe("escapeButtonText", () => {
  it("escapes what Viber would read as markup", () => {
    expect(escapeButtonText("A < B & <b>C</b>")).toBe("A &lt; B &amp; &lt;b&gt;C&lt;/b&gt;");
  });
});

describe("cardToKeyboard", () => {
  it("puts the buttons in a keyboard and the rest of the card in the message", () => {
    const result = cardToKeyboard(
      card({
        title: "Order #1",
        children: [
          { type: "text", content: "Ship it?" },
          actions(
            { type: "button", id: "yes", label: "Yes", value: "ship:1" },
            { type: "button", id: "no", label: "No <later>" },
            { type: "link-button", label: "Details", url: "https://shop.example/o/1" },
          ),
        ],
      } as never),
    );

    expect(result?.text).toBe("Order #1\nShip it?");
    expect(result?.keyboard).toEqual({
      Type: "keyboard",
      DefaultHeight: false,
      Buttons: [
        // The value, where there is one, is what a tap sends back.
        { Columns: 6, Rows: 1, ActionType: "reply", ActionBody: "ship:1", Text: "Yes" },
        { Columns: 6, Rows: 1, ActionType: "reply", ActionBody: "no", Text: "No &lt;later&gt;" },
        {
          Columns: 6,
          Rows: 1,
          ActionType: "open-url",
          ActionBody: "https://shop.example/o/1",
          Text: "Details",
          Silent: true,
        },
      ],
    });
  });

  it("finds buttons nested in sections, and keeps the section's text", () => {
    const result = cardToKeyboard(
      card({
        children: [
          {
            type: "section",
            children: [
              { type: "text", content: "Pick" },
              actions({ type: "button", id: "a", label: "A" }),
            ],
          },
        ],
      } as never),
    );
    expect(result?.text).toBe("Pick");
    expect(result?.keyboard.Buttons).toHaveLength(1);
  });

  it("leaves a disabled button out", () => {
    const result = cardToKeyboard(
      card({
        title: "T",
        children: [
          actions(
            { type: "button", id: "a", label: "A" },
            { type: "button", id: "b", label: "B", disabled: true },
          ),
        ],
      } as never),
    );
    expect(result?.keyboard.Buttons.map((b) => b.Text)).toEqual(["A"]);
  });

  it.each([
    ["no buttons", card({ title: "T", children: [{ type: "text", content: "x" }] } as never)],
    [
      "only disabled buttons",
      card({
        title: "T",
        children: [actions({ type: "button", id: "a", label: "A", disabled: true })],
      } as never),
    ],
    // A select has a prompt of its own that a row of buttons cannot carry.
    [
      "a select",
      card({
        title: "T",
        children: [
          actions({
            type: "select",
            id: "s",
            label: "Size",
            options: [{ label: "S", value: "s" }],
          }),
        ],
      } as never),
    ],
    [
      "a button with no label",
      card({ title: "T", children: [actions({ type: "button", id: "a" })] } as never),
    ],
    [
      "a link button with a non-web URL",
      card({
        title: "T",
        children: [actions({ type: "link-button", label: "x", url: "javascript:1" })],
      } as never),
    ],
    // A keyboard needs a message to hang from.
    [
      "nothing but buttons",
      card({ children: [actions({ type: "button", id: "a", label: "A" })] } as never),
    ],
    [
      "more buttons than a keyboard holds",
      card({
        title: "T",
        children: [
          actions(
            ...Array.from({ length: 25 }, (_, i) => ({
              type: "button",
              id: `b${i}`,
              label: `B${i}`,
            })),
          ),
        ],
      } as never),
    ],
  ])("returns null for a card with %s", (_label, input) => {
    expect(cardToKeyboard(input)).toBeNull();
  });

  it("accepts exactly as many buttons as a keyboard holds", () => {
    const buttons = Array.from({ length: 24 }, (_, i) => ({
      type: "button",
      id: `b${i}`,
      label: `B${i}`,
    }));
    expect(
      cardToKeyboard(card({ title: "T", children: [actions(...buttons)] } as never))?.keyboard
        .Buttons,
    ).toHaveLength(24);
  });
});

describe("buildCarousel", () => {
  it("lays each item out as picture, text and buttons", () => {
    const carousel = buildCarousel([
      {
        title: "Red <shoe>",
        text: "Size 42",
        imageUrl: "https://c/red.jpg",
        buttons: [
          { label: "Buy", reply: "buy:red" },
          { label: "Open", url: "https://shop.example/red" },
        ],
      },
    ]);

    expect(carousel).toEqual({
      Type: "rich_media",
      ButtonsGroupColumns: 6,
      ButtonsGroupRows: 7,
      Buttons: [
        { Columns: 6, Rows: 3, ActionType: "none", Image: "https://c/red.jpg" },
        {
          Columns: 6,
          Rows: 2,
          ActionType: "none",
          Text: "<b>Red &lt;shoe&gt;</b><br>Size 42",
          TextHAlign: "left",
          TextVAlign: "middle",
        },
        { Columns: 6, Rows: 1, ActionType: "reply", ActionBody: "buy:red", Text: "Buy" },
        {
          Columns: 6,
          Rows: 1,
          ActionType: "open-url",
          ActionBody: "https://shop.example/red",
          Text: "Open",
          Silent: true,
        },
      ],
    });
  });

  it("pads shorter cards, so the next card's picture cannot slide into them", () => {
    const carousel = buildCarousel([
      {
        title: "Tall",
        text: "t",
        imageUrl: "https://c/a.jpg",
        buttons: [{ label: "A", reply: "a" }],
      },
      { title: "Short" },
    ]);
    // Viber cuts the flat button list into cards every ButtonsGroupRows rows.
    expect(carousel.ButtonsGroupRows).toBe(6);
    const rows = carousel.Buttons.map((b) => b.Rows);
    expect(rows).toEqual([3, 2, 1, 1, 5]);
    expect(carousel.Buttons.at(-1)).toEqual({ Columns: 6, Rows: 5, ActionType: "none" });
    // Each card takes exactly one full block.
    expect(rows.slice(0, 3).reduce((a, b) => a! + b!, 0)).toBe(6);
    expect(rows.slice(3).reduce((a, b) => a! + b!, 0)).toBe(6);
  });

  it("does not pad when every card is the same height", () => {
    const carousel = buildCarousel([{ title: "A" }, { title: "B" }]);
    expect(carousel.ButtonsGroupRows).toBe(1);
    expect(carousel.Buttons).toHaveLength(2);
  });

  it.each([
    ["no items", []],
    ["seven items", Array.from({ length: 7 }, (_, i) => ({ title: `T${i}` }))],
    ["an item with no title", [{ title: " " }]],
    [
      "four buttons",
      [{ title: "T", buttons: Array.from({ length: 4 }, () => ({ label: "A", reply: "a" })) }],
    ],
    [
      "a card taller than seven rows",
      [
        {
          title: "T",
          text: "t",
          imageUrl: "https://c/a.jpg",
          buttons: Array.from({ length: 3 }, () => ({ label: "A", reply: "a" })),
        },
      ],
    ],
    ["a button with no label", [{ title: "T", buttons: [{ label: "", reply: "a" }] }]],
    ["a button with neither reply nor url", [{ title: "T", buttons: [{ label: "A" } as never] }]],
    ["a non-web image", [{ title: "T", imageUrl: "data:image/png;base64,AAAA" }]],
    ["a non-web button URL", [{ title: "T", buttons: [{ label: "A", url: "javascript:1" }] }]],
    ["something that is not a list", undefined as never],
  ])("refuses %s", (_label, items) => {
    expect(() => buildCarousel(items)).toThrow(ValidationError);
  });

  it("accepts six items and a card of exactly seven rows", () => {
    expect(
      buildCarousel(Array.from({ length: 6 }, (_, i) => ({ title: `T${i}` }))).Buttons,
    ).toHaveLength(6);
    const full = buildCarousel([
      {
        title: "T",
        imageUrl: "https://c/a.jpg",
        buttons: Array.from({ length: 3 }, () => ({ label: "A", reply: "a" })),
      },
    ]);
    expect(full.ButtonsGroupRows).toBe(7);
  });
});
