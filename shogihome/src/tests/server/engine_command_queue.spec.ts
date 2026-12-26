import { collectPostStopCommands } from "@/server/engine/command_queue";
import type { InternalUsiCommand } from "@/common/engine/relay_protocol";

describe("post-stop command selection", () => {
  it.each<{ name: string; commands: InternalUsiCommand[]; expected: InternalUsiCommand[] }>([
    { name: "handles an empty queue", commands: [], expected: [] },
    {
      name: "replays only the latest MultiPV and gameover in order",
      commands: [
        "setoption name MultiPV value 3",
        "gameover win",
        "setoption name MultiPV value 5",
        "gameover draw",
      ],
      expected: ["setoption name MultiPV value 5", "gameover draw"],
    },
    {
      name: "keeps the last new game and its preceding gameover",
      commands: [
        "gameover win",
        "usinewgame",
        "gameover draw",
        "usinewgame",
        "setoption name MultiPV value 2",
      ],
      expected: ["gameover draw", "usinewgame", "setoption name MultiPV value 2"],
    },
    {
      name: "preserves MultiPV across the last new game",
      commands: ["setoption name MultiPV value 3", "gameover draw", "usinewgame"],
      expected: ["gameover draw", "usinewgame", "setoption name MultiPV value 3"],
    },
    {
      name: "keeps only the latest MultiPV across multiple new games",
      commands: [
        "setoption name MultiPV value 2",
        "usinewgame",
        "setoption name MultiPV value 3",
        "gameover draw",
        "usinewgame",
      ],
      expected: ["gameover draw", "usinewgame", "setoption name MultiPV value 3"],
    },
    {
      name: "prefers MultiPV set after the last new game",
      commands: ["setoption name MultiPV value 3", "usinewgame", "setoption name MultiPV value 5"],
      expected: ["usinewgame", "setoption name MultiPV value 5"],
    },
    {
      name: "keeps a gameover after the last new game",
      commands: ["gameover win", "usinewgame", "gameover draw"],
      expected: ["gameover win", "usinewgame", "gameover draw"],
    },
  ])("$name without mutating its input", ({ commands, expected }) => {
    const queued = Object.freeze([...commands]);
    expect(collectPostStopCommands(queued)).toEqual(expected);
    expect(queued).toEqual(commands);
  });
});
