import { Position } from "tsshogi";
import { readKifuSearchQuery } from "@/common/file/kifu_search";
import { t } from "@/common/i18n";
import { HttpError } from "@/server/errors";
import { getNormalizedSfen } from "@/server/usi/sfen";

export function normalizeKifuSearchQuery(value: unknown) {
  try {
    const query = readKifuSearchQuery(value);
    const sfen = query.sfen ? getNormalizedSfen(query.sfen) : undefined;
    // Importers may generate overlong hand counts that normalization cannot parse back.
    if (query.sfen && (!sfen || !Position.isValidSFEN(sfen)))
      throw new Error("Invalid search position");
    return {
      ...query,
      sfen: sfen ?? undefined,
    };
  } catch {
    throw new HttpError(400, t.serverInvalidKifuSearch);
  }
}
