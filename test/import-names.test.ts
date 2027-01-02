import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

// pi loads src/ as it is: an import of "./x.js" where the file is x.ts is looked up as x.js first, and over 200 failed
// lookups held each session's first message for about 0.7 s (thenewcomputer/fluide-plugins#9030)
it("every relative import in src names the file that is there", () => {
  const wrong: string[] = [];
  let seen = 0;
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"))) {
    for (const [, name] of readFileSync(join(src, file), "utf8").matchAll(/(?:from|import\()\s*["'](\.[^"']*)["']/g)) {
      seen++;
      if (!existsSync(join(src, dirname(file), name))) wrong.push(`${file}: ${name}`);
    }
  }
  expect(seen).toBeGreaterThan(100);
  expect(wrong).toEqual([]);
});
