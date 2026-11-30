import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import puppeteer from "puppeteer";

const buildDirectory = resolve("build");
const cacheDirectory = resolve(".share-image-cache");
const width = 1200;
const height = 630;
const renderInputs = [
  import.meta.path,
  "bun.lock",
  "src/app.html",
  "src/routes/+layout.svelte",
  "src/routes/card/[...path]/+page.svelte",
  "src/routes/card/[...path]/+page.ts",
  "src/components/candidates.ts",
  "src/components/report_components/Sankey.svelte",
  "src/components/report_components/VoteCounts.svelte",
  "src/tooltip.ts",
  "static/card.css",
  "static/style.css",
];

export function cardCacheKey(renderer, report) {
  // Report pages expose more data than the card renders.
  return createHash("sha256").update(JSON.stringify([
    renderer,
    report.info.jurisdictionName,
    report.info.officeName,
    report.candidates.map(({ name }) => name),
    report.rounds.map(({ allocations, transfers }) => ({ allocations, transfers })),
    report.totalVotes,
  ])).digest("hex");
}

async function rendererKey(browser) {
  const hash = createHash("sha256").update(
    JSON.stringify([process.platform, process.arch, await browser.version()]),
  );
  for (const input of renderInputs) {
    hash.update(createHash("sha256").update(await Bun.file(input).bytes()).digest());
  }
  return hash.digest("hex");
}

function reportPaths() {
  const db = new Database(process.env.RANKED_VOTE_DB || "report_pipeline/reports.sqlite3", { readonly: true });
  try {
    return db.query("SELECT path || '/' || office AS path FROM reports ORDER BY path, office")
      .all().map(({ path }) => path);
  } finally {
    db.close();
  }
}

async function pngExists(path) {
  const file = Bun.file(path);
  if (!(await file.exists()) || file.size < 33) return false;
  const header = Buffer.from(await file.slice(0, 24).arrayBuffer());
  return header.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
    header.readUInt32BE(16) === width && header.readUInt32BE(20) === height;
}

async function renderCard(browser, server, reportPath) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      // Keep fonts and other resources independent of third-party services.
      if (request.url().startsWith(server.url.href)) request.continue();
      else request.abort();
    });

    const response = await page.goto(new URL(`card/${reportPath}`, server.url).href, {
      waitUntil: "networkidle0",
    });
    if (!response?.ok()) throw new Error(`Card page unavailable for ${reportPath}`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForSelector(".card", { visible: true });
    return await page.screenshot({ type: "png", clip: { x: 0, y: 0, width, height } });
  } finally {
    await page.close();
  }
}

async function generateShareImages() {
  const paths = reportPaths();
  await mkdir(cacheDirectory, { recursive: true });
  const staging = await mkdtemp(join(cacheDirectory, "render-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const filename = resolve(buildDirectory, "." + decodeURIComponent(new URL(request.url).pathname));
      if (!filename.startsWith(buildDirectory + sep)) return new Response(null, { status: 404 });
      const file = Bun.file(filename);
      if (await file.exists()) return new Response(file);
      const page = Bun.file(filename + ".html");
      return await page.exists() ? new Response(page) : new Response(null, { status: 404 });
    },
  });

  let browser;
  let generated = 0;
  try {
    browser = await puppeteer.launch({
      executablePath: process.env.CHROME_PATH || undefined,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    const renderer = await rendererKey(browser);
    for (let offset = 0; offset < paths.length; offset += 5) {
      const results = await Promise.allSettled(paths.slice(offset, offset + 5).map(async (reportPath) => {
        const report = await Bun.file(join(buildDirectory, "api", reportPath, "report.json")).json();
        const key = cardCacheKey(renderer, report);
        const image = join(cacheDirectory, key + ".png");
        if (!(await pngExists(image))) {
          const stagedImage = join(staging, key + ".png");
          // Identical cards may share a cache key. Use a unique temporary file per render.
          const temporaryImage = stagedImage + "." + crypto.randomUUID();
          await Bun.write(temporaryImage, await renderCard(browser, server, reportPath));
          if (!(await pngExists(temporaryImage))) throw new Error(`Invalid PNG for ${reportPath}`);
          await rename(temporaryImage, image);
          generated++;
        }
        const output = join(buildDirectory, "share", reportPath + ".png");
        await mkdir(dirname(output), { recursive: true });
        await copyFile(image, output);
        if (!(await pngExists(output))) throw new Error(`Invalid deployed image for ${reportPath}`);
      }));
      const failures = results.filter((result) => result.status === "rejected");
      if (failures.length) {
        throw new AggregateError(failures.map(({ reason }) => reason), "Share image generation failed");
      }
    }
    console.log(`Share images: ${generated} generated, ${paths.length - generated} reused, ${paths.length} verified in build/share.`);
  } finally {
    server.stop(true);
    await browser?.close();
    await rm(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) await generateShareImages();
