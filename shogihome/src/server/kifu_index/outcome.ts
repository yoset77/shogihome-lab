import { Color, importKIF, importKI2, Move, SpecialMoveType, type ImmutableNode } from "tsshogi";
import { importJKFSafely } from "@/common/file/jkf";
import { RecordFileFormat } from "@/common/file/record";
import type { KifuOutcome } from "@/common/kifu/outcome";

function lastNode(first: ImmutableNode) {
  let last = first;
  while (last.next) last = last.next;
  return last;
}

function kakinokiMainline(text: string, isKi2: boolean) {
  const variation = /^[ \u3000]*変化[：:]/gm;
  if (!variation.test(text)) return text;
  const movesStart = text.search(isKi2 ? /^(?:[ \u3000]*[▲△▼▽☗☖]|まで)/m : /^ *[0-9]+ +/m);
  if (movesStart < 0) return text;
  // Variation headers before the move section are ordinary metadata.
  variation.lastIndex = movesStart;
  const firstVariation = variation.exec(text);
  return firstVariation ? text.slice(0, firstVariation.index) : text;
}

function explicitKi2Outcome(text: string): KifuOutcome | undefined {
  // KI2 import normalizes endings like "後手の勝ち" to a reason without the named side.
  const ending = /^まで、?(?:[0-9]+手で)?([^\r\n]*)/m.exec(text)?.[1].replace(/\s/g, "");
  if (!ending) return;
  const match = /(?:^|により)(先手|後手|下手|上手)の?(?:反則|入玉)?(勝ち|負け)$/.exec(ending);
  if (!match) return;
  const black = match[1] === "先手" || match[1] === "下手";
  return black === (match[2] === "勝ち") ? "blackWin" : "whiteWin";
}

function outcomeFromEnding(last: ImmutableNode): KifuOutcome {
  if (last.move instanceof Move) return "none";
  const nextWins = last.nextColor === Color.BLACK ? "blackWin" : "whiteWin";
  const nextLoses = last.nextColor === Color.BLACK ? "whiteWin" : "blackWin";
  switch (last.move.type) {
    case SpecialMoveType.FOUL_WIN:
    case SpecialMoveType.ENTERING_OF_KING:
    case SpecialMoveType.WIN_BY_DEFAULT:
      return nextWins;
    case SpecialMoveType.RESIGN:
    case SpecialMoveType.MATE:
    case SpecialMoveType.TIMEOUT:
    case SpecialMoveType.FOUL_LOSE:
    case SpecialMoveType.LOSE_BY_DEFAULT:
    case SpecialMoveType.TRY:
      return nextLoses;
    case SpecialMoveType.DRAW:
    case SpecialMoveType.IMPASS:
    case SpecialMoveType.REPETITION_DRAW:
    case SpecialMoveType.MAX_MOVES:
      return "draw";
    case "any":
      // KIF/KI2 can retain these named endings as custom moves.
      if (last.move.name === "引き分け") return "draw";
      if (last.move.name === "トライ") return nextLoses;
      return "none";
    default:
      return "none";
  }
}

export function getIndexedKifuOutcome(
  first: ImmutableNode,
  format: RecordFileFormat,
  text: string,
): KifuOutcome {
  let last = lastNode(first);
  if (last.move instanceof Move || last.move.type === SpecialMoveType.START) return "none";

  // Importers can merge moves common to the mainline and a variation, extending
  // an unfinished mainline with an ending that only appears in the variation.
  if (format === RecordFileFormat.JKF) {
    const mainline = importJKFSafely(text, { mainlineOnly: true });
    return mainline instanceof Error ? "none" : outcomeFromEnding(lastNode(mainline.first));
  }
  const isKi2 = format === RecordFileFormat.KI2 || format === RecordFileFormat.KI2U;
  if (isKi2 || format === RecordFileFormat.KIF || format === RecordFileFormat.KIFU) {
    const mainlineText = kakinokiMainline(text, isKi2);
    if (mainlineText.length !== text.length) {
      const mainline = (isKi2 ? importKI2 : importKIF)(mainlineText);
      if (mainline instanceof Error) return "none";
      last = lastNode(mainline.first);
    }
    if (isKi2) {
      const explicit = explicitKi2Outcome(mainlineText);
      if (explicit) return explicit;
    }
  }
  return outcomeFromEnding(last);
}
