import { install, uninstall } from "@github/hotkey";

const enterActionListeners = new WeakMap<HTMLElement, EventListener>();
const enterActivatedSelector = [
  "button",
  "summary",
  "a[href]",
  'input[type="submit"]',
  'input[type="reset"]',
  'input[type="button"]',
  'input[type="image"]',
].join(",");

function isEnterActivatedElement(element: Element | null): element is HTMLElement {
  return element instanceof HTMLElement && element.matches(enterActivatedSelector);
}

function prioritizeFocusedEnterHandler(event: Event) {
  const path = (event as CustomEvent<{ path?: unknown }>).detail?.path;
  if (!Array.isArray(path) || path.length !== 1 || path[0] !== "Enter") return;
  const focused = document.activeElement;
  if (!isEnterActivatedElement(focused)) return;
  // Cancel the hotkey click and apply the focused control's native Enter action once.
  event.preventDefault();
  focused.click();
}

export function installHotKeyElement(target: HTMLElement) {
  if (!enterActionListeners.has(target)) {
    const listener = (event: Event) => prioritizeFocusedEnterHandler(event);
    enterActionListeners.set(target, listener);
    target.addEventListener("hotkey-fire", listener);
  }
  install(target);
}

export function uninstallHotKeyElement(target: HTMLElement) {
  const listener = enterActionListeners.get(target);
  if (listener) {
    target.removeEventListener("hotkey-fire", listener);
    enterActionListeners.delete(target);
  }
  uninstall(target);
}

function findHotKeyTargets(elem: HTMLElement): HTMLElement[] {
  // Nested dialogs register their own hotkeys.
  const owner = elem.closest("dialog");
  return Array.from(elem.querySelectorAll<HTMLElement>("[data-hotkey]")).filter(
    (target) => target.closest("dialog") === owner,
  );
}

function installHotKey(elem: HTMLElement) {
  for (const target of findHotKeyTargets(elem)) {
    installHotKeyElement(target);
  }
}

function uninstallHotKey(elem: HTMLElement) {
  for (const target of findHotKeyTargets(elem)) {
    uninstallHotKeyElement(target);
  }
}

const mainWindowElements: HTMLElement[] = [];
const dialogElements: HTMLElement[] = [];

export function installHotKeyForMainWindow(elem: HTMLElement) {
  // ダイアログが表示されていない場合はメイン画面が最前面にあるのでホットキーを有効にする。
  if (dialogElements.length === 0) {
    installHotKey(elem);
  }
  // 対象の要素をリストに保持しておく。
  mainWindowElements.push(elem);
}

export function uninstallHotKeyForMainWindow(elem: HTMLElement) {
  // ダイアログが表示されていない場合はメイン画面が最前面にあるのでホットキーを無効にする。
  if (dialogElements.length === 0) {
    uninstallHotKey(elem);
  }
  // 対象の要素をリストから除外する。
  for (let i = 0; i < mainWindowElements.length; i++) {
    if (mainWindowElements[i] === elem) {
      mainWindowElements.splice(i, 1);
      break;
    }
  }
}

export function installHotKeyForDialog(elem: HTMLElement | null | undefined) {
  if (!elem || dialogElements.includes(elem)) {
    return;
  }
  // ダイアログが他に無ければメイン画面のホットキーを無効にする。
  // ダイアログが他にあれば、そのダイアログのホットキーを無効にする。
  if (dialogElements.length === 0) {
    for (const e of mainWindowElements) {
      uninstallHotKey(e);
    }
  } else {
    uninstallHotKey(dialogElements[dialogElements.length - 1]);
  }
  // 対象のDOMツリーに含まれる要素のホットキーを有効にする。
  installHotKey(elem);
  // 対象の要素をリストに保持しておく。
  dialogElements.push(elem);
}

export function uninstallHotKeyForDialog(elem: HTMLElement | null | undefined) {
  if (!elem) {
    return;
  }
  const index = dialogElements.indexOf(elem);
  if (index < 0) {
    return;
  }
  const wasTop = index === dialogElements.length - 1;
  dialogElements.splice(index, 1);
  if (!wasTop) {
    return;
  }
  // 対象のDOMツリーに含まれる要素のホットキーを無効にする。
  uninstallHotKey(elem);
  // ダイアログが他に無ければメイン画面のホットキーを有効にする。
  // ダイアログが他にあれば、そのダイアログのホットキーを有効にする。
  if (dialogElements.length === 0) {
    for (const e of mainWindowElements) {
      installHotKey(e);
    }
  } else {
    installHotKey(dialogElements[dialogElements.length - 1]);
  }
}
