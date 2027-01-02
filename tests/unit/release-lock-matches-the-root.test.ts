/**
 * internal #348 — the release zips ship what release/package-lock.json pins (installed with npm ci by
 * release.yml and scripts/build-release-macos.mjs). The tests and the dev server run on the root lock.
 * Every package the release lock ships must be at the version the root lock runs, or the zip ships code
 * nothing here ran. `node scripts/sync-release-lock.mjs` regenerates the release lock from the root one.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../../${p}`, import.meta.url), "utf8"));
const releasePkg = read("release/package.json");
const releaseLock = read("release/package-lock.json");
const rootPkg = read("package.json");
const rootLock = read("package-lock.json");
const names = Object.keys(releasePkg.dependencies as Record<string, string>);

describe("release/package-lock.json", () => {
  it("ships the runtime packages the server imports", () => {
    expect(names.sort()).toEqual(["@modelcontextprotocol/sdk", "@nut-tree-fork/nut-js", "sharp", "ws", "zod"]);
  });

  it.each(names)("pins %s to the version the root lock runs", (name) => {
    const shipped = releaseLock.packages[`node_modules/${name}`]?.version;
    const tested = rootLock.packages[`node_modules/${name}`]?.version;
    expect(shipped).toBeDefined();
    expect(shipped).toBe(tested);
  });

  it.each(names)("asks for %s with the range the root asks for", (name) => {
    expect(releasePkg.dependencies[name]).toBe(rootPkg.devDependencies[name]);
  });

  it("is the lock of release/package.json (npm ci refuses a lock that does not match)", () => {
    expect(releaseLock.packages[""].dependencies).toEqual(releasePkg.dependencies);
  });

  it("carries the root's top-level overrides", () => {
    const rootOverrides = Object.fromEntries(
      Object.entries(rootPkg.overrides as Record<string, unknown>).filter(([, v]) => typeof v === "string"),
    );
    expect(releasePkg.overrides).toEqual(rootOverrides);
  });

  it("pins every package it ships to the version the root lock runs, not only the direct ones (gate 2 on #940)", () => {
    // Regenerate with `node scripts/sync-release-lock.mjs` after a change to the root lock.
    const drift = Object.entries(releaseLock.packages as Record<string, { version?: string }>)
      .filter(([k]) => k.startsWith("node_modules/"))
      .filter(([k, v]) => rootLock.packages[k]?.version !== v.version)
      .map(([k, v]) => `${k}: release ${v.version} / root ${rootLock.packages[k]?.version ?? "absent"}`);
    expect(drift).toEqual([]);
  });

  it("locks the Windows and the macOS binaries the zips need", () => {
    for (const k of ["node_modules/@img/sharp-win32-x64", "node_modules/@img/sharp-darwin-arm64", "node_modules/@nut-tree-fork/libnut-win32", "node_modules/@nut-tree-fork/libnut-darwin"]) {
      expect(releaseLock.packages[k], k).toBeDefined();
    }
  });
});

describe("package.json's nested overrides", () => {
  // npm can leave one copy behind when two nested entries name the same package: `npm install` and
  // `npm ci` both exit 0 on that lock (PR #1146). docs/release-process.md has the way to move them all.
  const floors = Object.entries(rootPkg.overrides as Record<string, unknown>).flatMap(([parent, v]) =>
    typeof v === "object" && v !== null
      ? Object.entries(v as Record<string, string>).map(([name, range]) => ({ parent, name, range }))
      : [],
  );
  const parse = (v: string) => v.split(".").map(Number);

  it.each(floors)("no locked $name is below the floor set under $parent ($range)", ({ name, range }) => {
    expect(range, "this check reads caret ranges only").toMatch(/^\^\d+\.\d+\.\d+$/);
    const [major, minor, patch] = parse(range.slice(1));
    const copies = Object.entries(rootLock.packages as Record<string, { version: string }>).filter(
      ([k, v]) => k.endsWith(`node_modules/${name}`) && parse(v.version)[0] === major,
    );
    expect(copies.length).toBeGreaterThan(0);
    const below = copies
      .filter(([, v]) => {
        const [, mi, pa] = parse(v.version);
        return mi < minor || (mi === minor && pa < patch);
      })
      .map(([k, v]) => `${k}: ${v.version}`);
    expect(below).toEqual([]);
  });
});
