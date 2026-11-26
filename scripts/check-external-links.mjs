import { readFileSync, readdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const projectsDirectory = join(root, "src/content/projects");
const timeoutMs = 15_000;
const attempts = 3;
const concurrency = 4;

// Some hosts reject HEAD requests or answer with a transient error, so retry
// with GET before reporting a link as broken.
const retryWithGet = new Set([403, 405, 501]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectLinks() {
  const links = new Map();
  let projectCount = 0;

  for (const entry of readdirSync(projectsDirectory, {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory()) {
      continue;
    }

    projectCount += 1;

    const file = join(projectsDirectory, entry.name, "index.json");
    const data = JSON.parse(readFileSync(file, "utf8"));
    const urls = [
      { url: data.repoUrl, source: `${entry.name}: repoUrl` },
      ...(data.links ?? []).map((link, index) => ({
        url: link.linkUrl,
        source: `${entry.name}: links[${index}]`,
      })),
    ];

    for (const { url, source } of urls) {
      if (!url) {
        continue;
      }

      const sources = links.get(url) ?? new Set();
      sources.add(source);
      links.set(url, sources);
    }
  }

  return { links, projectCount };
}

async function request(url, method) {
  const response = await fetch(url, {
    method,
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "portfolio-link-check/1.0" },
  });

  if (method === "GET") {
    await response.body?.cancel();
  }

  return response;
}

function isSuccess(status) {
  return status >= 200 && status < 400;
}

function errorMessage(error) {
  if (error.name === "TimeoutError") {
    return "timeout";
  }

  return error.cause?.code ?? error.cause?.message ?? error.message;
}

async function checkUrl(url) {
  let lastStatus = null;
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let headStatus = null;

    try {
      const response = await request(url, "HEAD");
      if (isSuccess(response.status)) {
        return { ok: true, status: response.status };
      }
      headStatus = response.status;
      lastStatus = response.status;
    } catch (error) {
      lastError = errorMessage(error);
    }

    if (headStatus === null || retryWithGet.has(headStatus)) {
      try {
        const response = await request(url, "GET");
        if (isSuccess(response.status)) {
          return { ok: true, status: response.status };
        }
        lastStatus = response.status;
        lastError = null;
      } catch (error) {
        lastError = errorMessage(error);
      }
    }

    if (attempt < attempts) {
      await sleep(attempt * 1_000);
    }
  }

  return { ok: false, status: lastStatus, error: lastError };
}

async function mapWithConcurrency(items, limit, worker) {
  let index = 0;

  async function run() {
    while (index < items.length) {
      const current = index;
      index += 1;
      await worker(items[current]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => run()),
  );
}

async function writeSummary(lines) {
  if (!process.env.GITHUB_STEP_SUMMARY) {
    return;
  }

  await appendFile(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

const { links, projectCount } = collectLinks();
const entries = [...links.entries()];
const broken = [];

console.log(
  `Checking ${entries.length} external link(s) from ${projectCount} project(s)...\n`,
);

await mapWithConcurrency(entries, concurrency, async ([url, sources]) => {
  const result = await checkUrl(url);
  const status = result.status ?? result.error ?? "unknown";

  if (result.ok) {
    console.log(`  ok   ${status}  ${url}`);
    return;
  }

  console.log(`  fail ${status}  ${url}`);
  broken.push({ url, sources: [...sources], status });
});

const summary = ["## External project links", ""];

if (broken.length === 0) {
  summary.push(
    `All ${entries.length} external links responded with a success status.`,
  );
  await writeSummary(summary);
  console.log(
    `\nLink check passed: ${entries.length} external link(s) reachable.`,
  );
} else {
  summary.push(`**${broken.length} broken link(s):**`, "");
  for (const { url, sources, status } of broken) {
    summary.push(`- \`${status}\` ${url} — ${sources.join(", ")}`);
  }
  await writeSummary(summary);

  for (const { url, sources } of broken) {
    console.error(`${url} (${sources.join(", ")})`);
  }
  console.error(`\n${broken.length} broken external link(s) found.`);
  process.exitCode = 1;
}
