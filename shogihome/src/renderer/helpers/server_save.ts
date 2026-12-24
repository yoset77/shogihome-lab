import { t } from "@/common/i18n";
import { useConfirmationStore } from "@/renderer/store/confirm";

// Returns undefined when the user cancels; errors still reject.
export async function sendWithOverwriteConfirmation(
  send: (overwrite: boolean) => Promise<Response>,
  path: string,
  overwriteCurrent = false,
): Promise<Response | undefined> {
  let response = await send(overwriteCurrent);
  if (!overwriteCurrent && response.status === 409) {
    if (!(await useConfirmationStore().ask(t.overwriteUploadConflicts(path)))) return undefined;
    response = await send(true);
  }
  if (!response.ok) throw new Error(await response.text());
  return response;
}

// False means the user cancelled; errors still reject and success returns true.
export async function saveWithOverwriteConfirmation(
  send: (overwrite: boolean) => Promise<Response>,
  path: string,
  overwriteCurrent = false,
): Promise<boolean> {
  return (await sendWithOverwriteConfirmation(send, path, overwriteCurrent)) !== undefined;
}
