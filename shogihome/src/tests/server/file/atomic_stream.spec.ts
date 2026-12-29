import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeStreamAtomic } from "@/server/file/atomic_stream";

describe("file/atomic_stream", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "shogihome-atomic-stream-"));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it("waits for the handler to stop after an asynchronous stream error", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    let releaseHandler!: () => void;
    const handlerBlocked = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    let errorObserved!: () => void;
    const errored = new Promise<void>((resolve) => {
      errorObserved = resolve;
    });
    let outcome: "pending" | "resolved" | "rejected" = "pending";

    const result = writeStreamAtomic(outputPath, async (stream) => {
      stream.once("error", () => errorObserved());
      handlerStarted();
      stream.destroy(new Error("stream failed"));
      await handlerBlocked;
    }).then(
      () => {
        outcome = "resolved";
      },
      () => {
        outcome = "rejected";
      },
    );
    await started;
    await errored;
    // Let the rejection branch reach its wait on the blocked handler.
    await new Promise((resolve) => setImmediate(resolve));

    expect(outcome).toBe("pending");
    releaseHandler();
    await result;
    expect(outcome).toBe("rejected");
  });

  it("does not publish when a stream error is observed before publication", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    fs.writeFileSync(outputPath, "old");
    let capturedStream!: fs.WriteStream;
    const lateError = new Error("late stream failure");

    await expect(
      writeStreamAtomic(
        outputPath,
        async (stream) => {
          capturedStream = stream;
          stream.end("new");
          await finished(stream);
        },
        {
          beforePublish: async () => {
            capturedStream.emit("error", lateError);
          },
        },
      ),
    ).rejects.toBe(lateError);

    expect(fs.readFileSync(outputPath, "utf8")).toBe("old");
    expect(fs.readdirSync(rootDir)).toEqual(["result.sfen"]);
  });

  it("does not replace an existing file when overwrite is disabled", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    fs.writeFileSync(outputPath, "old");
    const handler = vi.fn(async (stream: fs.WriteStream) => {
      stream.end("new");
      await finished(stream);
    });

    await expect(
      writeStreamAtomic(outputPath, handler, { overwrite: false }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(outputPath, "utf8")).toBe("old");
    expect(handler).not.toHaveBeenCalled();
    expect(fs.readdirSync(rootDir)).toEqual(["result.sfen"]);
    await writeStreamAtomic(outputPath, handler, { overwrite: true });
    expect(fs.readFileSync(outputPath, "utf8")).toBe("new");
  });

  it("still rejects a conflict created after the early existence check", async () => {
    const outputPath = path.join(rootDir, "race.sfen");
    await expect(
      writeStreamAtomic(
        outputPath,
        async (stream) => {
          stream.end("new");
        },
        {
          overwrite: false,
          beforePublish: async () => {
            fs.writeFileSync(outputPath, "racing writer");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(outputPath, "utf8")).toBe("racing writer");
    expect(fs.readdirSync(rootDir)).toEqual(["race.sfen"]);
  });

  it("does not create missing parent directories", async () => {
    const parent = path.join(rootDir, "missing", "nested");
    await expect(
      writeStreamAtomic(path.join(parent, "record.kif"), async (stream) => {
        stream.end("data");
        await finished(stream);
      }),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(rootDir, "missing"))).toBe(false);
  });

  it("replaces a file after a successful streamed write", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    fs.writeFileSync(outputPath, "old");

    await writeStreamAtomic(outputPath, async (stream) => {
      stream.end("new");
      await finished(stream);
    });

    expect(fs.readFileSync(outputPath, "utf8")).toBe("new");
    expect(fs.readdirSync(rootDir)).toEqual(["result.sfen"]);
  });

  it("supports long multibyte filenames without exceeding the temporary name limit", async () => {
    const name = "\u68cb".repeat(75) + ".kif";
    const outputPath = path.join(rootDir, name);

    await writeStreamAtomic(outputPath, async (stream) => {
      stream.end("kifu");
      await finished(stream);
    });

    expect(fs.readFileSync(outputPath, "utf8")).toBe("kifu");
    expect(fs.readdirSync(rootDir)).toEqual([name]);
  });

  it("publishes the target only after beforePublish completes", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    fs.writeFileSync(outputPath, "old");
    const observed: string[] = [];
    const onPublishFailed = vi.fn();

    await writeStreamAtomic(
      outputPath,
      async (stream) => {
        stream.end("new");
        await finished(stream);
      },
      {
        beforePublish: async (tempFilePath) => {
          observed.push(fs.readFileSync(tempFilePath, "utf8"));
          observed.push(fs.readFileSync(outputPath, "utf8"));
        },
        onPublished: () => {
          observed.push(fs.readFileSync(outputPath, "utf8"));
        },
        onPublishFailed,
      },
    );

    expect(observed).toEqual(["new", "old", "new"]);
    expect(onPublishFailed).not.toHaveBeenCalled();
    expect(fs.readFileSync(outputPath, "utf8")).toBe("new");
  });

  it("awaits rollback before removing the temporary file and unlocking on rename failure", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    fs.writeFileSync(outputPath, "old");
    const failure = new Error("rename failed");
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(failure);
    let tempPath = "";
    const observed: string[] = [];
    try {
      await expect(
        writeStreamAtomic(
          outputPath,
          async (stream) => {
            stream.end("new");
          },
          {
            beforePublish: async (file) => {
              tempPath = file;
            },
            onPublishFailed: async () => {
              await new Promise<void>((resolve) => setImmediate(resolve));
              if (fs.existsSync(`${outputPath}.lock`)) observed.push("locked");
              observed.push(fs.readFileSync(tempPath, "utf8"));
            },
          },
        ),
      ).rejects.toBe(failure);
    } finally {
      rename.mockRestore();
    }
    expect(observed).toEqual(["locked", "new"]);
    expect(fs.readFileSync(outputPath, "utf8")).toBe("old");
    expect(fs.readdirSync(rootDir)).toEqual(["result.sfen"]);
  });

  it("removes the temporary link after transient cleanup failures", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    const unlink = vi
      .spyOn(fs.promises, "unlink")
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }))
      .mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EPERM" }));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await writeStreamAtomic(
        outputPath,
        async (stream) => {
          stream.end("new");
        },
        { overwrite: false },
      );
      expect(unlink).toHaveBeenCalledTimes(3);
      expect(log).not.toHaveBeenCalled();
    } finally {
      unlink.mockRestore();
      log.mockRestore();
    }
    expect(fs.readFileSync(outputPath, "utf8")).toBe("new");
    expect(fs.readdirSync(rootDir)).toEqual(["result.sfen"]);
  });

  it.each([
    ["EACCES", 3],
    ["EIO", 1],
  ] as const)("keeps the published link on %s cleanup failure", async (code, attempts) => {
    const outputPath = path.join(rootDir, "result.sfen");
    const failure = Object.assign(new Error("cleanup failed"), { code });
    const unlink = vi.spyOn(fs.promises, "unlink").mockRejectedValue(failure);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onPublished = vi.fn();
    const onPublishFailed = vi.fn();
    try {
      await writeStreamAtomic(
        outputPath,
        async (stream) => {
          stream.end("new");
        },
        { overwrite: false, onPublished, onPublishFailed },
      );
      expect(unlink).toHaveBeenCalledTimes(attempts);
      expect(log).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith(expect.any(String), failure);
    } finally {
      unlink.mockRestore();
      log.mockRestore();
    }
    expect(onPublished).toHaveBeenCalledOnce();
    expect(onPublishFailed).not.toHaveBeenCalled();
    expect(fs.readFileSync(outputPath, "utf8")).toBe("new");
    expect(fs.existsSync(`${outputPath}.lock`)).toBe(false);
  });

  it("preserves the original error and unlocks even if rollback fails", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    const failure = new Error("prepare failed");
    const rollbackFailure = new Error("rollback failed");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        writeStreamAtomic(
          outputPath,
          async (stream) => {
            stream.end("new");
          },
          {
            beforePublish: async () => {
              throw failure;
            },
            onPublishFailed: async () => {
              throw rollbackFailure;
            },
          },
        ),
      ).rejects.toBe(failure);
      expect(log).toHaveBeenCalledWith(expect.any(String), rollbackFailure);
    } finally {
      log.mockRestore();
    }
    expect(fs.readdirSync(rootDir)).toEqual([]);
  });

  it("does not replace the target when beforePublish fails", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    fs.writeFileSync(outputPath, "old");

    await expect(
      writeStreamAtomic(
        outputPath,
        async (stream) => {
          stream.end("new");
          await finished(stream);
        },
        {
          beforePublish: async () => {
            throw new Error("prepare failed");
          },
        },
      ),
    ).rejects.toThrow("prepare failed");

    expect(fs.readFileSync(outputPath, "utf8")).toBe("old");
    expect(fs.readdirSync(rootDir)).toEqual(["result.sfen"]);
  });

  it("resolves when the post-publish callback fails", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    fs.writeFileSync(outputPath, "old");
    const errorListener = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        writeStreamAtomic(
          outputPath,
          async (stream) => {
            stream.end("new");
            await finished(stream);
          },
          {
            onPublished: () => {
              throw new Error("post-publish failed");
            },
          },
        ),
      ).resolves.toBeUndefined();
      expect(fs.readFileSync(outputPath, "utf8")).toBe("new");
      expect(errorListener).toHaveBeenCalled();
    } finally {
      errorListener.mockRestore();
    }
  });

  it.each(["handler", "beforePublish"])(
    "rejects when %s rejects without a reason",
    async (phase) => {
      const outputPath = path.join(rootDir, "result.sfen");
      fs.writeFileSync(outputPath, "old");
      const onPublished = vi.fn();

      await expect(
        writeStreamAtomic(
          outputPath,
          async (stream) => {
            stream.end("new");
            await finished(stream);
            if (phase === "handler") {
              return Promise.reject();
            }
          },
          {
            beforePublish: async () => {
              if (phase === "beforePublish") {
                return Promise.reject();
              }
            },
            onPublished,
          },
        ),
      ).rejects.toBeUndefined();

      expect(onPublished).not.toHaveBeenCalled();
      expect(fs.readFileSync(outputPath, "utf8")).toBe("old");
      expect(fs.readdirSync(rootDir)).toEqual(["result.sfen"]);
      await writeStreamAtomic(outputPath, async (stream) => {
        stream.end("retry");
        await finished(stream);
      });
      expect(fs.readFileSync(outputPath, "utf8")).toBe("retry");
    },
  );

  it("rejects with the handler error and keeps the target intact", async () => {
    const outputPath = path.join(rootDir, "result.sfen");
    fs.writeFileSync(outputPath, "old");

    await expect(
      writeStreamAtomic(outputPath, async () => {
        throw new Error("handler failed");
      }),
    ).rejects.toThrow("handler failed");

    expect(fs.readFileSync(outputPath, "utf8")).toBe("old");
    expect(fs.readdirSync(rootDir)).toEqual(["result.sfen"]);
  });
});
