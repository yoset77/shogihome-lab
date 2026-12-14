import { mount } from "@vue/test-utils";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { t } from "@/common/i18n";
import BusyMessage from "@/renderer/view/dialog/BusyMessage.vue";

describe("BusyMessage", () => {
  beforeAll(() => {
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value: vi.fn(),
    });
  });
  afterAll(() => Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal"));

  it.each(["button", "Escape"] as const)("cancels engine startup via %s", async (input) => {
    const wrapper = mount(BusyMessage, { global: { stubs: { Icon: true } } });
    const dialog = wrapper.get("dialog");
    const escape = () => dialog.trigger("keydown", { key: "Escape" });
    try {
      expect(wrapper.text()).toContain(t.processingPleaseWait);
      expect(wrapper.find("button").exists()).toBe(false);
      await escape();
      expect(wrapper.emitted("cancel")).toBeUndefined();

      await wrapper.setProps({ engineStartup: "starting" });
      expect(wrapper.text()).toContain(t.engineStarting);
      const button = wrapper.get<HTMLButtonElement>("button");
      if (input === "button") await button.trigger("click");
      else await escape();
      expect(wrapper.emitted("cancel")).toHaveLength(1);

      await wrapper.setProps({ engineStartup: "cancelling" });
      expect(wrapper.text()).toContain(t.engineStartupCancelling);
      expect(button.element.disabled).toBe(true);
      await escape();
      expect(wrapper.emitted("cancel")).toHaveLength(1);
    } finally {
      wrapper.unmount();
    }
  });
});
