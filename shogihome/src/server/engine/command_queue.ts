import type { InternalUsiCommand } from "@/common/engine/relay_protocol";

const findLast = (
  commands: readonly InternalUsiCommand[],
  predicate: (command: InternalUsiCommand) => boolean,
): { command: InternalUsiCommand; index: number } | undefined => {
  for (let index = commands.length - 1; index >= 0; index--) {
    const command = commands[index];
    if (predicate(command)) {
      return { command, index };
    }
  }
  return undefined;
};

export function collectPostStopCommands(
  queuedCommands: readonly InternalUsiCommand[],
): InternalUsiCommand[] {
  const startIndex = queuedCommands.lastIndexOf("usinewgame");
  const commands = queuedCommands.slice(startIndex >= 0 ? startIndex : 0);
  const result: InternalUsiCommand[] = [];

  // MultiPV persists across game boundaries, unlike gameover and usinewgame.
  const latestMultiPV = findLast(queuedCommands, (cmd) => cmd.startsWith("setoption name MultiPV"));
  const latestGameover = findLast(commands, (cmd) => cmd.startsWith("gameover"));

  if (startIndex >= 0) {
    const previousGameover = findLast(queuedCommands.slice(0, startIndex), (cmd) =>
      cmd.startsWith("gameover"),
    );
    if (previousGameover) result.push(previousGameover.command);
    result.push("usinewgame");
  }
  if (latestMultiPV) {
    result.push(latestMultiPV.command);
  }
  if (latestGameover) {
    result.push(latestGameover.command);
  }
  return result;
}
