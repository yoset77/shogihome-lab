import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import {
  installHotKeyElement,
  uninstallHotKeyElement,
  installHotKeyForMainWindow,
  uninstallHotKeyForMainWindow,
  installHotKeyForDialog,
  uninstallHotKeyForDialog,
} from "@/renderer/devices/hotkey";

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

describe("hotkey dialog stack", () => {
  const mainRoots: HTMLElement[] = [];
  const dialogRoots: HTMLElement[] = [];

  const createRoot = (hotkey: string) => {
    const root = document.createElement("div");
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.hotkey = hotkey;
    const click = vi.fn();
    button.addEventListener("click", click);
    root.appendChild(button);
    document.body.appendChild(root);
    return { root, button, click };
  };

  const installMain = (hotkey: string) => {
    const root = createRoot(hotkey);
    installHotKeyForMainWindow(root.root);
    mainRoots.push(root.root);
    return root;
  };

  const installDialog = (hotkey: string) => {
    const root = createRoot(hotkey);
    installHotKeyForDialog(root.root);
    dialogRoots.push(root.root);
    return root;
  };

  afterEach(() => {
    for (const root of dialogRoots.splice(0).reverse()) {
      uninstallHotKeyForDialog(root);
    }
    for (const root of mainRoots.splice(0).reverse()) {
      uninstallHotKeyForMainWindow(root);
    }
    document.body.innerHTML = "";
  });

  it("restores the main window hotkeys after nested dialogs close", () => {
    const main = installMain("x");
    const first = installDialog("y");
    const second = installDialog("z");

    press(main.button, "x");
    expect(main.click).not.toHaveBeenCalled();

    press(first.button, "y");
    expect(first.click).not.toHaveBeenCalled();

    press(second.button, "z");
    expect(second.click).toHaveBeenCalledOnce();

    uninstallHotKeyForDialog(second.root);
    second.root.remove();
    press(first.button, "y");
    expect(first.click).toHaveBeenCalledOnce();

    uninstallHotKeyForDialog(first.root);
    first.root.remove();
    press(main.button, "x");
    expect(main.click).toHaveBeenCalledOnce();
  });

  it("keeps parent hotkeys when a nested child dialog closes while still in the DOM", () => {
    const main = installMain("x");
    const createDialog = (name: string) => {
      const dialog = document.createElement("dialog");
      const escape = document.createElement("button");
      escape.type = "button";
      escape.dataset.hotkey = "Escape";
      escape.dataset.test = `${name}-escape`;
      const escapeClick = vi.fn();
      escape.addEventListener("click", escapeClick);
      const enter = document.createElement("button");
      enter.type = "button";
      enter.dataset.hotkey = "Enter";
      enter.dataset.test = `${name}-enter`;
      const enterClick = vi.fn();
      enter.addEventListener("click", enterClick);
      dialog.append(escape, enter);
      return { dialog, escapeClick, enterClick };
    };
    const parent = createDialog("parent");
    const child = createDialog("child");
    parent.dialog.appendChild(child.dialog);
    document.body.appendChild(parent.dialog);
    dialogRoots.push(parent.dialog, child.dialog);

    installHotKeyForDialog(parent.dialog);
    installHotKeyForDialog(child.dialog);

    // onBeforeUnmount runs before Vue detaches the child dialog from the parent.
    uninstallHotKeyForDialog(child.dialog);
    child.dialog.remove();

    press(document.body, "Escape");
    expect(parent.escapeClick).toHaveBeenCalledOnce();
    expect(child.escapeClick).not.toHaveBeenCalled();
    press(document.body, "Enter");
    expect(parent.enterClick).toHaveBeenCalledOnce();
    expect(child.enterClick).not.toHaveBeenCalled();

    uninstallHotKeyForDialog(parent.dialog);
    parent.dialog.remove();
    press(document.body, "Escape");
    press(document.body, "Enter");
    expect(child.escapeClick).not.toHaveBeenCalled();
    expect(child.enterClick).not.toHaveBeenCalled();
    press(main.button, "x");
    expect(main.click).toHaveBeenCalledOnce();
  });

  it("ignores duplicate installs and unknown or empty uninstalls", () => {
    const main = installMain("x");
    const dialog = installDialog("y");

    installHotKeyForDialog(dialog.root);
    uninstallHotKeyForDialog(document.createElement("div"));
    uninstallHotKeyForDialog(null);

    press(dialog.button, "y");
    expect(dialog.click).toHaveBeenCalledOnce();
    press(main.button, "x");
    expect(main.click).not.toHaveBeenCalled();

    uninstallHotKeyForDialog(dialog.root);
    dialog.root.remove();
    press(main.button, "x");
    expect(main.click).toHaveBeenCalledOnce();
  });

  it("does not retain a detached menu when its dialog ref is cleared by a submenu", () => {
    const main = installMain("x");
    const fileMenu = installDialog("y");
    // FileMenu releases its dialog before v-if detaches it and clears the ref.
    uninstallHotKeyForDialog(fileMenu.root);
    fileMenu.root.remove();
    uninstallHotKeyForDialog(null);

    const specialMenu = installDialog("z");
    press(main.button, "x");
    expect(main.click).not.toHaveBeenCalled();
    press(specialMenu.button, "z");
    expect(specialMenu.click).toHaveBeenCalledOnce();

    uninstallHotKeyForDialog(specialMenu.root);
    specialMenu.root.remove();
    press(main.button, "x");
    expect(main.click).toHaveBeenCalledOnce();
    press(document.body, "y");
    expect(fileMenu.click).not.toHaveBeenCalled();
  });

  it("does not keep a closed nested menu dialog as a main-window hotkey", async () => {
    const mainClick = vi.fn();
    const NestedMenu = {
      setup() {
        const dialog = ref<HTMLDialogElement>();
        const showSubmenu = ref(false);
        onMounted(() => installHotKeyForDialog(dialog.value));
        onBeforeUnmount(() => uninstallHotKeyForDialog(dialog.value));
        const openSubmenu = () => {
          uninstallHotKeyForDialog(dialog.value);
          showSubmenu.value = true;
        };
        return { dialog, showSubmenu, openSubmenu };
      },
      template: `
        <dialog v-if="!showSubmenu" ref="dialog">
          <button data-hotkey="Escape" class="menu-close">close</button>
          <button class="open-submenu" @click="openSubmenu">submenu</button>
        </dialog>
      `,
    };
    const Host = {
      components: { NestedMenu },
      setup() {
        const root = ref<HTMLElement>();
        const showMenu = ref(false);
        onMounted(() => installHotKeyForMainWindow(root.value!));
        onBeforeUnmount(() => uninstallHotKeyForMainWindow(root.value!));
        return { root, showMenu, mainClick };
      },
      template: `
        <div ref="root">
          <button data-hotkey="x" class="main-action" @click="mainClick">main</button>
          <button class="open-menu" @click="showMenu = true">open</button>
          <NestedMenu v-if="showMenu" />
        </div>
      `,
    };

    const wrapper = mount(Host);
    try {
      await wrapper.find(".open-menu").trigger("click");
      await nextTick();
      const menuClose = wrapper.find(".menu-close").element;
      const menuClick = vi.fn();
      menuClose.addEventListener("click", menuClick);

      await wrapper.find(".open-submenu").trigger("click");
      await nextTick();
      expect(wrapper.find("dialog").exists()).toBe(false);

      press(document.body, "Escape");
      expect(menuClick).not.toHaveBeenCalled();
      press(document.body, "x");
      expect(mainClick).toHaveBeenCalledOnce();
    } finally {
      wrapper.unmount();
    }
  });
});
