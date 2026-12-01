/**
 * `numu-theme deploy`: which local files go into a store's workspace, and the
 * theme id they are registered under.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  collectWorkspaceFiles,
  formatProblems,
  storeThemeId,
} from "../commands/deploy";

let dir: string;

const write = (rel: string, content: string | Buffer) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "numu-deploy-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("collectWorkspaceFiles", () => {
  it("takes the text source and leaves the rest behind", () => {
    write("theme.json", '{"id":"mine"}');
    write("src/sections/hero.tsx", "export default 1;");
    write("schemas/sections/hero.json", "{}");
    write("node_modules/react/index.js", "x");
    write("dist/theme.js", "x");
    write(".env", "SECRET=1");
    write(".git/HEAD", "ref");
    write("package-lock.json", "{}");

    const { files, binary, tooLarge } = collectWorkspaceFiles(dir);

    expect([...files.keys()].sort()).toEqual([
      "schemas/sections/hero.json",
      "src/sections/hero.tsx",
      "theme.json",
    ]);
    expect(binary).toEqual([]);
    expect(tooLarge).toEqual([]);
  });

  it("carries fonts and images as data URLs", () => {
    const font = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0xa7, 0x00, 0xff]);
    write("public/brand.woff2", font);

    const { files, binary } = collectWorkspaceFiles(dir);

    expect(files.get("public/brand.woff2")).toBe(
      `data:font/woff2;base64,${font.toString("base64")}`,
    );
    expect(binary).toEqual([]);
  });

  it("reports what a workspace cannot hold", () => {
    write("theme.json", "{}");
    write("src/model.bin", Buffer.from([0xff, 0xfe, 0x00]));
    write("src/big.ts", "x".repeat(512 * 1024 + 1));
    write("public/hero.png", Buffer.alloc(1024 * 1024 + 1, 1));
    write("public/ok.png", Buffer.alloc(600 * 1024, 1));

    const { files, binary, tooLarge } = collectWorkspaceFiles(dir);

    expect([...files.keys()].sort()).toEqual(["public/ok.png", "theme.json"]);
    expect(binary).toEqual(["src/model.bin"]);
    expect(tooLarge.sort()).toEqual(["public/hero.png", "src/big.ts"]);
  });

  it("keeps Arabic text as text", () => {
    write("locales/ar.json", '{"hello":"أهلاً"}');
    expect(collectWorkspaceFiles(dir).files.get("locales/ar.json")).toContain("أهلاً");
  });
});

describe("storeThemeId", () => {
  const store = "ab12cd34-0000-4000-8000-000000000000";

  it("makes the id unique to the store, once", () => {
    expect(storeThemeId("my-theme", store)).toBe("my-theme-ab12cd34");
    expect(storeThemeId("my-theme-ab12cd34", store)).toBe("my-theme-ab12cd34");
  });
});

describe("formatProblems", () => {
  it("names the file, line and column an editor's terminal can open", () => {
    expect(
      formatProblems([
        { file: "src/sections/hero.tsx", line: 12, column: 8, message: 'Expected ">"' },
        { file: "src/lib/cart.ts", line: null, column: null, message: 'Could not find "./x".' },
        { file: null, line: null, column: null, message: "eval() is not allowed" },
      ]),
    ).toBe(
      [
        '  src/sections/hero.tsx:12:8  Expected ">"',
        '  src/lib/cart.ts  Could not find "./x".',
        "  eval() is not allowed",
      ].join("\n"),
    );
  });
});
