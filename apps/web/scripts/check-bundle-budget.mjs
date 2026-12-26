#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(scriptDir, "..");
const defaultBudgetPath = path.join(scriptDir, "bundle-budget.json");

const kinds = [
  {
    key: "entryJs",
    label: "entry js",
    budgetKey: "entryJsMaxBytes",
    pattern: "dist/assets/index-*.js",
    matches: (name) => /^index-.+\.js$/.test(name),
  },
  {
    key: "vendorReact",
    label: "vendor react",
    budgetKey: "vendorReactMaxBytes",
    pattern: "dist/assets/vendor-react-*.js",
    matches: (name) => /^vendor-react-.+\.js$/.test(name),
  },
  {
    key: "entryCss",
    label: "entry css",
    budgetKey: "entryCssMaxBytes",
    pattern: "dist/assets/index-*.css",
    matches: (name) => /^index-.+\.css$/.test(name),
  },
];

export function loadBudgets(configPath = defaultBudgetPath) {
  const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  for (const kind of kinds) {
    const value = parsed[kind.budgetKey];
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${kind.budgetKey} must be a positive integer byte budget`);
    }
  }
  return Object.freeze({
    entryJsMaxBytes: parsed.entryJsMaxBytes,
    vendorReactMaxBytes: parsed.vendorReactMaxBytes,
    entryCssMaxBytes: parsed.entryCssMaxBytes,
  });
}

function posixBase(assetUrl) {
  return assetUrl.split("?")[0].split("#")[0].split("/").pop() || "";
}

function referencedEntryJs(html) {
  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/type=["']module["']/i.test(tag)) continue;
    const src = tag.match(/src=["']([^"']+)["']/i)?.[1] || "";
    const base = posixBase(src);
    if (/^index-.+\.js$/.test(base)) return base;
  }
  return "";
}

function referencedEntryCss(html) {
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/rel=["']stylesheet["']/i.test(tag)) continue;
    const href = tag.match(/href=["']([^"']+)["']/i)?.[1] || "";
    const base = posixBase(href);
    if (/^index-.+\.css$/.test(base)) return base;
  }
  return "";
}

function selectAsset(files, kind, referenced = "") {
  if (referenced && files.includes(referenced)) return { file: referenced };
  const matches = files.filter(kind.matches);
  if (matches.length === 1) return { file: matches[0] };
  if (matches.length === 0) return { error: `missing ${kind.pattern}` };
  return { error: `ambiguous ${kind.pattern}: ${matches.join(", ")}` };
}

export function collectBundleMetrics(distDir = path.join(webRoot, "dist")) {
  const assetsDir = path.join(distDir, "assets");
  const files = fs.existsSync(assetsDir)
    ? fs.readdirSync(assetsDir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name)
    : [];
  const htmlPath = path.join(distDir, "index.html");
  const html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, "utf8") : "";
  const referenced = {
    entryJs: referencedEntryJs(html),
    entryCss: referencedEntryCss(html),
    vendorReact: "",
  };
  const metrics = {};
  for (const kind of kinds) {
    const selected = selectAsset(files, kind, referenced[kind.key]);
    if (selected.error) {
      metrics[kind.key] = { ...kind, file: "", bytes: 0, error: selected.error };
      continue;
    }
    const filePath = path.join(assetsDir, selected.file);
    metrics[kind.key] = {
      ...kind,
      file: `assets/${selected.file}`,
      bytes: fs.statSync(filePath).size,
      error: "",
    };
  }
  const legacyKatexFonts = files.filter((name) => /^KaTeX_.*\.(?:ttf|woff)$/i.test(name)).sort();
  metrics.legacyKatexFonts = {
    key: "legacyKatexFonts",
    label: "legacy katex fonts",
    files: legacyKatexFonts,
    count: legacyKatexFonts.length,
  };
  return metrics;
}

export function evaluateBundleBudget(metrics, budgets = loadBudgets()) {
  const checks = {};
  for (const kind of kinds) {
    const metric = metrics[kind.key];
    const budget = budgets[kind.budgetKey];
    if (!metric || metric.error || !metric.file) {
      checks[kind.key] = {
        ok: false,
        status: "missing",
        file: metric?.file || "",
        actual: metric?.bytes || 0,
        budget,
        message: metric?.error || `missing ${kind.pattern}`,
      };
      continue;
    }
    const overBy = metric.bytes - budget;
    const ok = overBy <= 0;
    checks[kind.key] = {
      ok,
      status: ok ? "pass" : "exceeded",
      file: metric.file,
      actual: metric.bytes,
      budget,
      message: ok
        ? `${metric.file}: ${kind.label} ${metric.bytes} / ${budget} bytes`
        : `${metric.file}: ${kind.label} ${metric.bytes} bytes > ${budget} bytes budget (over by ${overBy} bytes)`,
    };
  }
  const legacyCount = metrics.legacyKatexFonts?.count ?? 0;
  const legacyFiles = metrics.legacyKatexFonts?.files ?? [];
  checks.legacyKatexFonts = {
    ok: legacyCount === 0,
    status: legacyCount === 0 ? "pass" : "exceeded",
    file: legacyFiles.join(", "),
    actual: legacyCount,
    budget: 0,
    message:
      legacyCount === 0
        ? "legacy katex fonts: 0 .ttf/.woff files (woff2 only)"
        : `legacy katex fonts: found ${legacyCount} forbidden .ttf/.woff file(s): ${legacyFiles.slice(0, 3).join(", ")}`,
  };
  return { ok: Object.values(checks).every((check) => check.ok), checks };
}

function kib(bytes) {
  return (bytes / 1024).toFixed(2);
}

export function formatBudgetResult(result) {
  const lines = [`bundle budget ${result.ok ? "pass" : "failed"}`];
  for (const kind of kinds) {
    const check = result.checks[kind.key];
    if (check.status === "missing") {
      lines.push(`  ${kind.label}: ${check.message}`);
    } else {
      lines.push(`  ${check.message} (${kib(check.actual)} / ${kib(check.budget)} KiB)`);
    }
  }
  if (result.checks.legacyKatexFonts) {
    lines.push(`  ${result.checks.legacyKatexFonts.message}`);
  }
  return lines.join("\n");
}

export function checkBundleBudget(distDir = path.join(webRoot, "dist"), budgets = loadBudgets()) {
  const metrics = collectBundleMetrics(distDir);
  return { metrics, ...evaluateBundleBudget(metrics, budgets) };
}

function parseDistArg(argv) {
  const flag = argv.indexOf("--dist");
  if (flag >= 0) {
    const value = argv[flag + 1];
    if (!value) throw new Error("--dist requires a path");
    return path.resolve(value);
  }
  const positional = argv.find((arg) => !arg.startsWith("--"));
  return positional ? path.resolve(positional) : path.join(webRoot, "dist");
}

export function main(argv = process.argv.slice(2)) {
  try {
    const result = checkBundleBudget(parseDistArg(argv), loadBudgets());
    if (argv.includes("--json")) {
      console.log(JSON.stringify({ ok: result.ok, checks: result.checks, metrics: result.metrics }, null, 2));
    } else {
      console.log(formatBudgetResult(result));
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`bundle budget failed: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
