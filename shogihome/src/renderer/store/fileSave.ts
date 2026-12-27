import { computed, nextTick, reactive, ref } from "vue";
import { basename } from "@/common/file/name";
import { isValidServerEntryName } from "@/common/file/upload";
import { normalizePath, trimTrailingPathSeparators } from "@/common/helpers/path";
import { t } from "@/common/i18n";

export type FileSaveDestination = "device" | "server" | "serverOverwrite";

export type FileSaveOptions = {
  title: string;
  defaultPath: string;
  // Initial destination for legacy single-destination dialogs.
  server: boolean;
  // Initial destination when multiple destinations are offered.
  initialDestination?: FileSaveDestination;
  // Destinations offered to the user. Defaults to the single destination above.
  destinations?: readonly FileSaveDestination[];
  // Preset server path used for the server directory.
  serverPath?: string;
  // Path of the record currently open on the server, shown as an overwrite action.
  overwritePath?: string;
  extensions: readonly string[];
};

export type FileSaveSelection = { type: "save"; path: string } | { type: "overwrite" };

function parseDefaultPath(defaultPath: string, extensions: readonly string[]) {
  const path = normalizePath(defaultPath.replace(/^server:\/\//, ""));
  const name = basename(path);
  const extension = extensions.find((ext) => name.toLowerCase().endsWith(ext)) ?? extensions[0];
  return {
    baseName: name.toLowerCase().endsWith(extension) ? name.slice(0, -extension.length) : name,
    extension,
  };
}

export function useFileSaveDraft(options: FileSaveOptions) {
  const destinations: readonly FileSaveDestination[] =
    options.destinations && options.destinations.length > 0
      ? options.destinations
      : [options.server ? "server" : "device"];
  const fallbackDestination = options.server ? "server" : "device";
  const initialDestination: FileSaveDestination =
    options.initialDestination && destinations.includes(options.initialDestination)
      ? options.initialDestination
      : destinations.includes(fallbackDestination)
        ? fallbackDestination
        : destinations[0];
  const destination = ref<FileSaveDestination>(initialDestination);
  const serverPresetPath = normalizePath(
    (options.serverPath ?? (options.server ? options.defaultPath : "")).replace(/^server:\/\//, ""),
  );
  const defaultDraft = parseDefaultPath(options.defaultPath, options.extensions);
  const baseName = ref(defaultDraft.baseName);
  const extension = ref(defaultDraft.extension);
  const directory = ref(
    "server://" +
      (destinations.includes("server") && serverPresetPath
        ? serverPresetPath.split("/").slice(0, -1).join("/")
        : ""),
  );
  const relativeDirectory = computed(() =>
    trimTrailingPathSeparators(normalizePath(directory.value.replace(/^server:\/\//, ""))),
  );
  const fileName = computed(() => baseName.value + extension.value);
  const error = computed(() => {
    // Overwriting always targets the fixed path of the open server record.
    if (destination.value === "serverOverwrite") return "";
    if (!baseName.value || !isValidServerEntryName(fileName.value)) {
      return t.invalidServerEntryName(fileName.value);
    }
    if (
      !options.extensions.includes(extension.value) ||
      (destination.value === "server" &&
        (!directory.value ||
          (relativeDirectory.value &&
            relativeDirectory.value.split("/").some((part) => !isValidServerEntryName(part)))))
    ) {
      return t.serverInvalidDestination;
    }
    return "";
  });
  const path = computed(() => {
    if (destination.value === "serverOverwrite" && options.overwritePath) {
      return options.overwritePath;
    }
    return destination.value === "server" || destination.value === "serverOverwrite"
      ? `server://${relativeDirectory.value ? relativeDirectory.value + "/" : ""}${fileName.value}`
      : fileName.value;
  });
  return { destinations, destination, baseName, extension, directory, path, error };
}

class FileSaveStore {
  id = 0;
  options?: FileSaveOptions;
  private resolve?: (selection?: FileSaveSelection) => void;

  async show(options: FileSaveOptions): Promise<FileSaveSelection | undefined> {
    if (this.options) return undefined;
    this.id++;
    this.options = {
      ...options,
      extensions: [...options.extensions],
      destinations: options.destinations ? [...options.destinations] : undefined,
    };
    const selection = await new Promise<FileSaveSelection | undefined>((resolve) => {
      this.resolve = resolve;
    });
    // Remove the input modal before its caller opens a busy or confirmation modal.
    await nextTick();
    return selection;
  }

  finish(path = ""): void {
    this.settle(path ? { type: "save", path } : undefined);
  }

  finishOverwrite(): void {
    this.settle({ type: "overwrite" });
  }

  private settle(selection?: FileSaveSelection): void {
    const resolve = this.resolve;
    this.options = undefined;
    this.resolve = undefined;
    resolve?.(selection);
  }
}

export const createFileSaveStore = () => reactive(new FileSaveStore());
const store = createFileSaveStore();
export const useFileSaveStore = () => store;
