import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import {
  loadYaneuraOuBook,
  mergeYaneuraOuBook,
  searchYaneuraOuBookMovesOnTheFly,
  storeYaneuraOuBook,
  validateBookPositionOrdering,
} from "@/server/book/yaneuraou";
import type { BookEntry } from "@/server/book/types";
import { getTempPathForTesting } from "@/tests/helpers/temp";

describe("server/book/yaneuraou", () => {
  it("does not interpret bare carriage returns in comments as position or move lines", async () => {
    const sfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1";
    const entries = new Map<string, BookEntry>([
      [
        sfen,
        {
          type: "normal",
          minPly: 1,
          comment: "",
          moves: [{ usi: "7g7f", comment: "note\rsfen forged\r2g2f none 0 1 1" }],
        },
      ],
    ]);
    const directory = getTempPathForTesting();
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, "safe-comment.db");
    await storeYaneuraOuBook({ format: "yane2016", entries }, fs.createWriteStream(filePath));
    const loaded = await loadYaneuraOuBook(fs.createReadStream(filePath));
    expect(loaded.entries.size).toBe(1);
    expect(loaded.entries.get(sfen)?.moves).toHaveLength(1);
  });
  it.each(["\n", "\r\n"])(
    "preserves position and move comments on-the-fly with %j",
    async (eol) => {
      const sfen = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1";
      const text = [
        "#YANEURAOU-DB2016 1.00",
        `sfen ${sfen}`,
        "#position comment",
        "//\u5c40\u9762",
        "2g2f none 42 20 1 #inline",
        "#\u6307\u3057\u624b",
        "//second line",
        "7g7f none 20 18 2",
        "#another move",
        "sfen lnsgkgsnl/1r7/p1ppp1bpp/1p3pp2/7P1/2P6/PP1PPPP1P/1B3S1R1/LNSGKG1NL b - 1",
        "7i6h none 0 10 1",
        "",
      ].join(eol);
      const directory = getTempPathForTesting();
      fs.mkdirSync(directory, { recursive: true });
      const filePath = path.join(directory, `comments-${eol.length}.db`);
      fs.writeFileSync(filePath, text);
      const file = await fs.promises.open(filePath, "r");
      try {
        const expected = (await loadYaneuraOuBook(Readable.from([text]))).entries.get(sfen);
        expect(expected).toMatchObject({
          comment: "position comment\n\u5c40\u9762",
          moves: [
            { usi: "2g2f", comment: "inline\n\u6307\u3057\u624b\nsecond line" },
            { usi: "7g7f", comment: "another move" },
          ],
        });
        expect(await searchYaneuraOuBookMovesOnTheFly(sfen, file, Buffer.byteLength(text))).toEqual(
          expected,
        );
      } finally {
        await file.close();
      }
    },
  );

  describe("on-the-fly probes", () => {
    async function withFile(
      name: string,
      text: string,
      test: (file: fs.promises.FileHandle, size: number) => Promise<void>,
    ) {
      const directory = getTempPathForTesting();
      const filePath = path.join(directory, name);
      await fs.promises.mkdir(directory, { recursive: true });
      await fs.promises.writeFile(filePath, text);
      const file = await fs.promises.open(filePath, "r");
      try {
        await test(file, Buffer.byteLength(text));
      } finally {
        await file.close();
      }
    }

    const first = "+B3g3l/5rgk1/pB+P1ppn1p/n4spp1/1G1SP3P/K2P5/1+pS3P2/P2+l+r4/LNP6 b SNL2Pg2p";
    const second = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b -";

    it("decodes a complete SFEN from its probe without a second read", async () => {
      const text = `#YANEURAOU-DB2016 1.00\n#${" ".repeat(200)}\nsfen ${second} 42\n7g7f none 10 20 1\n`;
      await withFile("probe-read.db", text, async (file, size) => {
        const read = vi.spyOn(file, "read");
        expect(await searchYaneuraOuBookMovesOnTheFly(`${second} 1`, file, size)).toMatchObject({
          minPly: 42,
          moves: [{ usi: "7g7f" }],
        });
        expect(read).toHaveBeenCalledTimes(2);
        expect(read.mock.calls[0][0]).toBe(read.mock.calls[1][0]);
      });
    });

    it.each(["\n", "\r\n"])("finds boundary positions around long entries with %j", async (eol) => {
      const text = [
        "#YANEURAOU-DB2016 1.00",
        `sfen ${first}`,
        `#${"あ".repeat(1666)}`,
        "9f9e 8g7g 0 32 1",
        `sfen ${second} 42`,
        `#${"指".repeat(1666)}`,
        "2g2f none 42 20 1",
      ].join(eol);
      const expected = (await loadYaneuraOuBook(Readable.from([text]))).entries;
      await withFile(`long-probe-${eol.length}.db`, text, async (file, size) => {
        const keys = [`${first} 1`, `${second} 1`, `${second.replace(" b -", " w -")} 1`];
        expect(
          await Promise.all(keys.map((sfen) => searchYaneuraOuBookMovesOnTheFly(sfen, file, size))),
        ).toEqual(keys.map((key) => expected.get(key)));
      });
    });

    it.each(["", "\ufeff"])("finds an SFEN at the head of a headerless file (%j)", async (bom) => {
      const text = `${bom}sfen ${second} 1\n7g7f none 10 20 1\n`;
      await withFile(`headerless-${bom.length}.db`, text, async (file, size) => {
        expect(await searchYaneuraOuBookMovesOnTheFly(`${second} 1`, file, size)).toMatchObject({
          moves: [{ usi: "7g7f" }],
        });
      });
    });

    // The first 4 KiB probe ends at byte 9095. Split either the SFEN line or its marker.
    it.each([9070, 9093])(
      "finds an SFEN crossing the probe boundary at byte %i",
      async (offset) => {
        const header = "#YANEURAOU-DB2016 1.00\n#";
        const entry = `${header}${"x".repeat(offset - header.length - 1)}\nsfen ${second} 23\n7g7f none 10 20 1\n#`;
        const text = entry.padEnd(10_000, "x");
        await withFile(`split-probe-${offset}.db`, text, async (file, size) => {
          const expected = (await loadYaneuraOuBook(Readable.from([text]))).entries.get(
            `${second} 1`,
          );
          expect(await searchYaneuraOuBookMovesOnTheFly(`${second} 1`, file, size)).toEqual(
            expected,
          );
        });
      },
    );

    it("stops before the next position when its marker crosses the entry read boundary", async () => {
      const prefix = "9f9e 8g7g 0 32 1\n#";
      const body = prefix.padEnd(8 * 1024 - 3, "x") + "\n";
      const text =
        `#YANEURAOU-DB2016 1.00\nsfen ${first}\n${body}` + `sfen ${second} 42\n2g2f none 42 20 1\n`;
      const expected = (await loadYaneuraOuBook(Readable.from([text]))).entries;
      await withFile("split-next-position.db", text, async (file, size) => {
        expect(await searchYaneuraOuBookMovesOnTheFly(`${first} 1`, file, size)).toEqual(
          expected.get(`${first} 1`),
        );
      });
    });
  });

  describe("loadYaneuraOuBook", () => {
    it("ok", async () => {
      const input = Readable.from([
        "#YANEURAOU-DB2016 1.00\n",
        "sfen +P1kg3nl/1ps2b3/+P3p3p/2pgsr1p1/s2p1pP2/2P1P1pR1/1SNG1P2P/1KG6/7NL w N2LPb2p 78\n",
        "4e4f 9c9d 120 40 2\n",
        "6e6f 6g6h -32 32 0\n",
        "sfen lnB4nl/4k1g2/p3pps2/1G5rp/1pPPsb3/3p2P1P/PPS1PP3/2G1KSGP1/LN5NL w R2Pp 64\n",
        "4e7h+ none 540 38 1\n",
        "2d8d none 140 36 1\n",
        "sfen +B3g3l/5rgk1/pB+P1ppn1p/n4spp1/1G1SP3P/K2P5/1+pS3P2/P2+l+r4/LNP6 b SNL2Pg2p\n",
        "9f9e 8g7g 0 32 1\n",
      ]);
      const book = await loadYaneuraOuBook(input);
      expect(book.entries.size).toBe(3);
      expect(Object.fromEntries(book.entries)).toEqual({
        "+P1kg3nl/1ps2b3/+P3p3p/2pgsr1p1/s2p1pP2/2P1P1pR1/1SNG1P2P/1KG6/7NL w N2LPb2p 1": {
          type: "normal",
          comment: "",
          moves: [
            { usi: "4e4f", usi2: "9c9d", score: 120, depth: 40, count: 2, comment: "" },
            { usi: "6e6f", usi2: "6g6h", score: -32, depth: 32, count: 0, comment: "" },
          ],
          minPly: 78,
        },
        "lnB4nl/4k1g2/p3pps2/1G5rp/1pPPsb3/3p2P1P/PPS1PP3/2G1KSGP1/LN5NL w R2Pp 1": {
          type: "normal",
          comment: "",
          moves: [
            { usi: "4e7h+", usi2: undefined, score: 540, depth: 38, count: 1, comment: "" },
            { usi: "2d8d", usi2: undefined, score: 140, depth: 36, count: 1, comment: "" },
          ],
          minPly: 64,
        },
        "+B3g3l/5rgk1/pB+P1ppn1p/n4spp1/1G1SP3P/K2P5/1+pS3P2/P2+l+r4/LNP6 b SNL2Pg2p 1": {
          type: "normal",
          comment: "",
          moves: [{ usi: "9f9e", usi2: "8g7g", score: 0, depth: 32, count: 1, comment: "" }],
          minPly: 0,
        },
      });
    });

    it("invalid header", async () => {
      const input = Readable.from([
        "#YANEURAOU-DB2016 2.00\n",
        "sfen +P1kg3nl/1ps2b3/+P3p3p/2pgsr1p1/s2p1pP2/2P1P1pR1/1SNG1P2P/1KG6/7NL w N2LPb2p 78\n",
        "4e4f 9c9d 120 40 2\n",
        "6e6f 6g6h -32 32 0\n",
        "sfen lnB4nl/4k1g2/p3pps2/1G5rp/1pPPsb3/3p2P1P/PPS1PP3/2G1KSGP1/LN5NL w R2Pp 64\n",
        "4e7h+ none 540 38 1\n",
        "2d8d none 140 36 1\n",
        "sfen +B3g3l/5rgk1/pB+P1ppn1p/n4spp1/1G1SP3P/K2P5/1+pS3P2/P2+l+r4/LNP6 b SNL2Pg2p\n",
        "9f9e 8g7g 0 32 1\n",
      ]);
      await expect(loadYaneuraOuBook(input)).rejects.toThrow(
        "Unsupported book header: #YANEURAOU-DB2016 2.00",
      );
    });
  });

  describe("batched writing", () => {
    // Large enough to exceed the 256 KiB write batch threshold so the tests
    // exercise multi-flush behavior of the overwrite-save path.
    const positionCount = 4000;
    const sfenFor = (i: number) => `${i}/9/9/9/9/9/9/9/9 b - 1`;
    const entryFor = (i: number): BookEntry => ({
      type: "normal",
      comment: i % 3 === 0 ? `comment-${i}` : "",
      moves: [
        {
          usi: "7g7f",
          usi2: "3c3d",
          score: i,
          depth: 20,
          count: i + 1,
          comment: i % 2 ? `move-${i}` : "",
        },
        { usi: "2g2f", usi2: undefined, score: -i || 0, depth: 18, count: 2, comment: "" },
      ],
      minPly: 1,
    });

    async function writeToTempFile(
      name: string,
      write: (stream: fs.WriteStream) => Promise<void>,
    ): Promise<string> {
      const directory = getTempPathForTesting();
      fs.mkdirSync(directory, { recursive: true });
      const filePath = path.join(directory, name);
      await write(fs.createWriteStream(filePath));
      return filePath;
    }

    it("store round-trips many positions without data loss", async () => {
      const entries = new Map<string, BookEntry>();
      for (let i = 0; i < positionCount; i++) {
        entries.set(sfenFor(i), entryFor(i));
      }
      const filePath = await writeToTempFile("batch-store.db", (stream) =>
        storeYaneuraOuBook({ format: "yane2016", entries }, stream),
      );
      // Guard that the fixture actually crosses the batch threshold.
      expect(fs.statSync(filePath).size).toBeGreaterThan(256 * 1024);
      const loaded = await loadYaneuraOuBook(fs.createReadStream(filePath));
      expect(loaded.entries.size).toBe(positionCount);
      expect(Object.fromEntries(loaded.entries)).toEqual(Object.fromEntries(entries));
    });

    it("merge round-trips many positions with patches without data loss", async () => {
      const baseEntries = new Map<string, BookEntry>();
      for (let i = 0; i < positionCount; i += 2) {
        baseEntries.set(sfenFor(i), entryFor(i));
      }
      const basePath = await writeToTempFile("batch-base.db", (stream) =>
        storeYaneuraOuBook({ format: "yane2016", entries: baseEntries }, stream),
      );
      // Patch every base position and add every missing one.
      const patchEntries = new Map<string, BookEntry>();
      const expected = new Map<string, BookEntry>();
      for (let i = 0; i < positionCount; i++) {
        const entry = entryFor(i + positionCount);
        patchEntries.set(sfenFor(i), entry);
        expected.set(sfenFor(i), entry);
      }
      const mergedPath = await writeToTempFile("batch-merged.db", (stream) =>
        mergeYaneuraOuBook(
          fs.createReadStream(basePath),
          { format: "yane2016", entries: patchEntries },
          stream,
        ),
      );
      expect(fs.statSync(mergedPath).size).toBeGreaterThan(256 * 1024);
      const loaded = await loadYaneuraOuBook(fs.createReadStream(mergedPath));
      expect(loaded.entries.size).toBe(positionCount);
      expect(Object.fromEntries(loaded.entries)).toEqual(Object.fromEntries(expected));
    });
  });

  describe("validateBookPositionOrdering", async () => {
    it("ordered", async () => {
      const input = Readable.from([
        "#YANEURAOU-DB2016 1.00\n",
        "sfen +B3g3l/5rgk1/pB+P1ppn1p/n4spp1/1G1SP3P/K2P5/1+pS3P2/P2+l+r4/LNP6 b SNL2Pg2p\n",
        "9f9e 8g7g 0 32 1\n",
        "sfen +P1kg3nl/1ps2b3/+P3p3p/2pgsr1p1/s2p1pP2/2P1P1pR1/1SNG1P2P/1KG6/7NL w N2LPb2p 78\n",
        "4e4f 9c9d 120 40 2\n",
        "6e6f 6g6h -32 32 0\n",
        "sfen lnB4nl/4k1g2/p3pps2/1G5rp/1pPPsb3/3p2P1P/PPS1PP3/2G1KSGP1/LN5NL w R2Pp 64\n",
        "4e7h+ none 540 38 1\n",
        "2d8d none 140 36 1\n",
      ]);
      expect(await validateBookPositionOrdering(input)).toBeTruthy();
    });

    it("not ordered", async () => {
      const input = Readable.from([
        "#YANEURAOU-DB2016 1.00\n",
        "sfen +P1kg3nl/1ps2b3/+P3p3p/2pgsr1p1/s2p1pP2/2P1P1pR1/1SNG1P2P/1KG6/7NL w N2LPb2p 78\n",
        "4e4f 9c9d 120 40 2\n",
        "6e6f 6g6h -32 32 0\n",
        "sfen lnB4nl/4k1g2/p3pps2/1G5rp/1pPPsb3/3p2P1P/PPS1PP3/2G1KSGP1/LN5NL w R2Pp 64\n",
        "4e7h+ none 540 38 1\n",
        "2d8d none 140 36 1\n",
        "sfen +B3g3l/5rgk1/pB+P1ppn1p/n4spp1/1G1SP3P/K2P5/1+pS3P2/P2+l+r4/LNP6 b SNL2Pg2p\n",
        "9f9e 8g7g 0 32 1\n",
      ]);
      expect(await validateBookPositionOrdering(input)).toBeFalsy();
    });
  });
});
