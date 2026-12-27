import { afterEach, describe, expect, it, vi } from "vitest";
import { installHotKeyElement, uninstallHotKeyElement } from "@/renderer/devices/hotkey";

const press = (element: Element, key: string) =>
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

describe("hotkey focus priority", () => {
  const installed: HTMLElement[] = [];

  afterEach(() => {
    for (const element of installed.splice(0)) {
      uninstallHotKeyElement(element);
    }
    document.body.innerHTML = "";
  });

  const append = <T extends HTMLElement>(element: T) => {
    document.body.appendChild(element);
    return element;
  };

  const install = (element: HTMLElement) => {
    installHotKeyElement(element);
    installed.push(element);
    return element;
  };

  const createButton = (hotkey?: string) => {
    const button = document.createElement("button");
    button.type = "button";
    if (hotkey) button.dataset.hotkey = hotkey;
    return append(button);
  };

  it("lets a focused button handle Enter instead of firing an Enter hotkey", () => {
    const saveClick = vi.fn();
    const cancelClick = vi.fn();
    const save = install(createButton("Enter"));
    save.addEventListener("click", saveClick);
    const cancel = createButton();
    cancel.addEventListener("click", cancelClick);
    cancel.focus();

    press(cancel, "Enter");

    expect(cancelClick).toHaveBeenCalledOnce();
    expect(saveClick).not.toHaveBeenCalled();
  });

  it("fires a focused Enter hotkey button only once", () => {
    const saveClick = vi.fn();
    const save = install(createButton("Enter"));
    save.addEventListener("click", saveClick);
    save.focus();

    press(save, "Enter");

    expect(saveClick).toHaveBeenCalledOnce();
  });

  it("fires the Enter hotkey when focus is on a radio button", () => {
    const saveClick = vi.fn();
    const save = install(createButton("Enter"));
    save.addEventListener("click", saveClick);
    const radio = document.createElement("input");
    radio.type = "radio";
    append(radio);
    radio.focus();

    press(radio, "Enter");

    expect(saveClick).toHaveBeenCalledOnce();
  });

  it("lets a focused link handle Enter", () => {
    const saveClick = vi.fn();
    const linkClick = vi.fn();
    const save = install(createButton("Enter"));
    save.addEventListener("click", saveClick);
    const link = document.createElement("a");
    link.href = "https://example.com/";
    link.addEventListener("click", (event) => {
      event.preventDefault();
      linkClick();
    });
    append(link);
    link.focus();

    press(link, "Enter");

    expect(linkClick).toHaveBeenCalledOnce();
    expect(saveClick).not.toHaveBeenCalled();
  });

  it("keeps Escape hotkeys active when another button is focused", () => {
    const closeClick = vi.fn();
    const close = install(createButton("Escape"));
    close.addEventListener("click", closeClick);
    const other = createButton();
    other.focus();

    press(other, "Escape");

    expect(closeClick).toHaveBeenCalledOnce();
  });
});
