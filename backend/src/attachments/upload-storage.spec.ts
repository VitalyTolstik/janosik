import { randomUUID } from "node:crypto";
import {
  link,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BadRequestException } from "@nestjs/common";
import { temporaryUpload } from "./upload-storage";

describe("temporary uploads", () => {
  let root: string;
  let file: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "janosik-upload-"));
    file = path.join(root, ".tmp-" + randomUUID());
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reads only the requested prefix, streams the body and promotes it once", async () => {
    const bytes = Buffer.alloc(10000, 7);
    await writeFile(file, bytes);
    const upload = await temporaryUpload(root, file);
    expect(await upload.prefix(32)).toEqual(bytes.subarray(0, 32));
    const data = [];
    for await (const chunk of await upload.stream()) data.push(chunk);
    expect(Buffer.concat(data)).toEqual(bytes);
    const promoted = path.join(root, "promoted.bin");
    await upload.moveTo(promoted);
    await upload.remove();
    expect(await readFile(promoted)).toEqual(bytes);
  });

  it("returns a short file as-is", async () => {
    await writeFile(file, "abc");
    const upload = await temporaryUpload(root, file);
    expect((await upload.prefix()).toString()).toBe("abc");
  });

  it("accepts only generated scratch names immediately inside the root", async () => {
    const other = path.join(root, "existing.txt");
    await writeFile(other, "keep");
    for (const candidate of [
      other,
      path.basename(file),
      path.join(root, "nested", path.basename(file)),
      path.join(os.tmpdir(), path.basename(file)),
      undefined,
    ]) {
      await expect(temporaryUpload(root, candidate)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
    expect(await readFile(other, "utf8")).toBe("keep");
  });

  it.each([
    ["symlink", symlink],
    ["hard link", link],
  ] as const)(
    "rejects a %s in place of a regular scratch file",
    async (_label, create) => {
      const other = path.join(root, "existing.txt");
      await writeFile(other, "keep");
      await create(other, file);
      await expect(temporaryUpload(root, file)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(await readFile(other, "utf8")).toBe("keep");
    },
  );
});
