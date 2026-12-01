import { Command } from "commander";
import * as fs from "fs";
import * as path from "path";
import { loadConfig } from "../utils/config";
import { validateTheme } from "../utils/validator";
import { apiRequest } from "../utils/api";

/** What a store workspace refuses or never needs. */
const SKIP_DIRS = new Set(["node_modules", "dist"]);
const SKIP_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
]);
/** The workspace's own limits: per source file, and per font or image. */
const MAX_FILE_BYTES = 512 * 1024;
const MAX_ASSET_BYTES = 1024 * 1024;
/** The fonts and images a workspace holds; the API takes them as data URLs. */
const BINARY_MIME: Record<string, string> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
};
const POLL_MS = 2000;
const BUILD_TIMEOUT_MS = 8 * 60 * 1000;

export interface WorkspaceFiles {
  /** path (posix, relative) -> content: text, or a data URL for a font or image */
  files: Map<string, string>;
  /** Files a workspace cannot hold: neither text nor a known font or image. */
  binary: string[];
  tooLarge: string[];
}

/**
 * The files of a theme directory that go into a store's workspace: its text
 * source, and its fonts and images as base64 data URLs. Dot entries,
 * `node_modules`, `dist` and lockfiles stay behind, the same way `push`
 * leaves them out of its zip.
 */
export function collectWorkspaceFiles(dir: string): WorkspaceFiles {
  const out: WorkspaceFiles = { files: new Map(), binary: [], tooLarge: [] };
  const decoder = new TextDecoder("utf-8", { fatal: true });

  const walk = (current: string, prefix: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full, rel);
        continue;
      }
      if (!entry.isFile() || SKIP_FILES.has(entry.name)) continue;
      const bytes = fs.readFileSync(full);
      const mime = BINARY_MIME[path.extname(entry.name).slice(1).toLowerCase()];
      if (bytes.byteLength > (mime ? MAX_ASSET_BYTES : MAX_FILE_BYTES)) {
        out.tooLarge.push(rel);
        continue;
      }
      if (mime) {
        out.files.set(rel, `data:${mime};base64,${bytes.toString("base64")}`);
        continue;
      }
      try {
        out.files.set(rel, decoder.decode(bytes));
      } catch {
        out.binary.push(rel);
      }
    }
  };
  walk(dir, "");
  return out;
}

/**
 * A theme id no other store can hold: `<id>-<first 8 of the store id>`, the
 * same rule the hub's code editor uses. The platform registers a built theme
 * under its `theme.json` id, and ids are unique across all merchants.
 */
export function storeThemeId(id: string, storeId: string): string {
  const suffix = `-${storeId.replace(/-/g, "").slice(0, 8)}`;
  return id.endsWith(suffix) ? id : `${id}${suffix}`;
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** Turn a refused request into something the user can act on. */
function explain(status: number, data: unknown): string {
  if (status === 401) return "Not logged in, or the token expired. Run: numu-theme login";
  if (status === 403 || status === 404) {
    return "This account cannot change that store's theme. Check the store id, and that you are logged in as the store's owner or as a team member whose role has the Themes permissions.";
  }
  const detail =
    data && typeof data === "object" && "detail" in data
      ? (data as { detail: unknown }).detail
      : data;
  return `Request failed (${status}): ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
}

export interface BuildProblem {
  file: string | null;
  line: number | null;
  column: number | null;
  message: string;
}

interface BuildStatus {
  status: string;
  error?: string | null;
  problems?: BuildProblem[];
}

/** Where a failed build points, one place per line, as an editor's terminal
 *  links them: `src/sections/hero.tsx:12:8  Expected ">"`. */
export function formatProblems(problems: BuildProblem[]): string {
  return problems
    .map((p) => {
      const where = p.file
        ? `${p.file}${p.line ? `:${p.line}${p.column ? `:${p.column}` : ""}` : ""}  `
        : "";
      return `  ${where}${p.message}`;
    })
    .join("\n");
}

/**
 * Put a locally built theme on a store you own.
 *
 * `push`, `submit` and `install` go through the marketplace and need a
 * partner account. This goes the way the hub's "Edit code" does: the theme's
 * source is written into the store's own workspace, and Publish builds it in
 * NUMU's sandbox and makes it the store's theme. Any store owner can use it.
 */
export const deployCommand = new Command("deploy")
  .description("Put this theme on a store you own (no partner account needed)")
  .option("-d, --dir <directory>", "Theme directory", ".")
  .option("-s, --store <store_id>", "Store id (the hub shows it under Themes)")
  .option(
    "--prune",
    "Delete workspace files that are not in this directory",
    false,
  )
  .option(
    "--no-publish",
    "Upload only; review and publish from the hub's code editor",
  )
  .option(
    "--preview",
    "Build without going live and print a link that shows it on the store",
    false,
  )
  .action(
    async (options: {
      dir: string;
      store?: string;
      prune: boolean;
      publish: boolean;
      preview: boolean;
    }) => {
      const config = loadConfig();
      if (!config.token) fail("Not logged in. Run: numu-theme login");
      const storeId = options.store ?? config.store_id;
      if (!storeId) {
        fail(
          "Which store? Pass --store <store_id>. The hub shows the id under Online store > Themes.",
        );
      }

      const check = validateTheme(options.dir);
      if (!check.valid) {
        check.errors.forEach((e) => console.error(`  ✗ ${e}`));
        process.exit(1);
      }

      const local = collectWorkspaceFiles(options.dir);
      const manifestText = local.files.get("theme.json");
      if (!manifestText) fail("No theme.json in this directory.");
      const manifest = JSON.parse(manifestText) as { id?: unknown };
      if (typeof manifest.id !== "string" || !manifest.id) {
        fail("theme.json needs an `id`.");
      }
      const themeId = storeThemeId(manifest.id, storeId);
      local.files.set(
        "theme.json",
        `${JSON.stringify({ ...manifest, id: themeId }, null, 2)}\n`,
      );

      if (local.tooLarge.length) {
        fail(
          `These files are over the workspace limit (${MAX_FILE_BYTES / 1024} KB for source, ${MAX_ASSET_BYTES / 1024 / 1024} MB for a font or image):\n` +
            local.tooLarge.map((f) => `  ${f}`).join("\n") +
            "\nUpload large images under Online store > Files in the hub and use their URLs.",
        );
      }
      if (local.binary.length) {
        console.warn(
          "Left out (a store workspace holds source, fonts and images only):\n" +
            local.binary.map((f) => `  ${f}`).join("\n") +
            "\nIf the theme imports one of these the build will fail.\n",
        );
      }

      const base = `/stores/${storeId}/themes/code`;
      const listed = await apiRequest<{ files: { path: string }[] }>(
        "GET",
        `${base}/files`,
      );
      if (listed.status !== 200) fail(explain(listed.status, listed.data));
      const extra = listed.data.files
        .map((f) => f.path)
        .filter((p) => !local.files.has(p));
      if (extra.length && !options.prune) {
        fail(
          `The store's workspace has ${extra.length} file(s) this directory does not:\n` +
            extra.slice(0, 15).map((f) => `  ${f}`).join("\n") +
            (extra.length > 15 ? `\n  … and ${extra.length - 15} more` : "") +
            "\nNothing was changed. Pass --prune to delete them, or copy them here first.",
        );
      }

      console.log(
        `Uploading ${local.files.size} files to the workspace as "${themeId}"...`,
      );
      for (const [filePath, content] of local.files) {
        const res = await apiRequest(
          "PUT",
          `${base}/files/${encodePath(filePath)}`,
          { content },
        );
        if (res.status !== 200) {
          fail(`${filePath}: ${explain(res.status, res.data)}`);
        }
      }
      for (const filePath of extra) {
        const res = await apiRequest(
          "DELETE",
          `${base}/files/${encodePath(filePath)}`,
        );
        if (res.status !== 200) {
          fail(`${filePath}: ${explain(res.status, res.data)}`);
        }
      }
      if (extra.length) console.log(`Deleted ${extra.length} stale file(s).`);

      if (!options.publish) {
        console.log(
          "\n✓ Uploaded. Nothing is live yet: open Online store > Themes > Edit code in the hub to publish.",
        );
        return;
      }

      const live = !options.preview;
      console.log(
        live
          ? "Publishing. Shoppers see this theme as soon as the build passes."
          : "Building a preview. Shoppers stay on the current theme.",
      );
      const started = await apiRequest<{ build_id: string }>(
        "POST",
        `${base}/${live ? "publish" : "build"}`,
      );
      if (started.status !== 200 && started.status !== 202) {
        fail(explain(started.status, started.data));
      }

      const deadline = Date.now() + BUILD_TIMEOUT_MS;
      let last = "";
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const poll = await apiRequest<BuildStatus>(
          "GET",
          `/stores/${storeId}/themes/external/builds/${started.data.build_id}`,
        );
        // A poll can miss (a restart, a blip); the build itself goes on.
        if (poll.status !== 200) continue;
        if (poll.data.status !== last) {
          last = poll.data.status;
          console.log(`  ${last}`);
        }
        if (last === "complete") {
          if (live) {
            console.log("\n✓ Live on your store.");
            return;
          }
          const preview = await apiRequest<{ preview_url: string }>(
            "POST",
            `${base}/builds/${started.data.build_id}/preview`,
          );
          if (preview.status !== 200) {
            fail(explain(preview.status, preview.data));
          }
          console.log(
            `\n✓ Built, not live. See it on the store (the link works for 30 minutes, in the browser that opens it):\n  ${preview.data.preview_url}\n\nTo make it live, run this again without --preview, or press "Make it live" in the hub's code editor.`,
          );
          return;
        }
        if (last === "failed") {
          const problems = poll.data.problems ?? [];
          fail(
            `\nThe build failed, and your store is unchanged:\n${
              problems.length
                ? formatProblems(problems)
                : (poll.data.error ?? "(no detail)")
            }`,
          );
        }
      }
      fail(
        "\nStill building after 8 minutes. Check Online store > Themes > Edit code in the hub.",
      );
    },
  );
