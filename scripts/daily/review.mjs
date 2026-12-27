#!/usr/bin/env node
/**
 * Offers a day's held articles to a person: for a product with `review` in its blog/product.json ("held": the ones a check
 * held back; "all": every article), makes the branch review/<product>-<date> in the content repository, in which they are
 * approved. Merging its pull request publishes them; closing it leaves them out. The pull request itself is opened by the
 * content repository (.github/workflows/review.yml there) from this commit's message, so no key here needs that right.
 *
 *   node scripts/daily/review.mjs     # CONTENT_DIR in a git clone, TODAY, BLOG_CONFIG; prints the branch, or why there is none
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setField } from "../content-queue.mjs";
import { CONTENT_DIR, today } from "./config.mjs";
import { loadConfiguredProduct } from "./products.mjs";
import { loadItems } from "./record.mjs";

export const branchOf = (product, date) => `review/${product.id}-${date}`;

/** The day's articles that wait for a person: written, not published, not approved. */
export const waiting = (items, product, date) => (["held", "all"].includes(product.review)
  ? items.filter((i) => i.date === date && (i.meta.product || "brain") === product.id && i.meta.publish !== true && i.meta.approved !== true) : []);

/** An article's file as approved: what held it stays on record as waived. */
export function approvedText(text, meta) {
  const results = Object.fromEntries(Object.entries(meta.checks?.results ?? {}).map(([k, v]) => [k, v === "fail" ? "waived" : v]));
  let out = text;
  for (const [k, v] of Object.entries({ approved: true, publish: true, ...(meta.lang === "en" ? { index: true } : {}), checks: { pass: true, results, reasons: meta.checks?.reasons ?? [] } })) out = setField(out, k, v);
  return out;
}

/** The commit message: the pull request's title, then its text (reasons first, then each article to read). */
export function reviewMessage(held, product, date) {
  const en = held.find((i) => i.lang === "en") ?? held[0];
  const lines = [`Review: ${en.meta.title}`, "", `This ${product.name} article for ${date} was not published by itself. **Merge to publish it, close to leave it out.** You can edit the text in this branch first.`, ""];
  for (const it of held) {
    lines.push(`**Why ${it.lang} was held**`, "", ...(it.meta.checks?.reasons ?? []).slice(0, 20).map((r) => `- ${String(r).replace(/\s+/g, " ").slice(0, 400)}`), "");
  }
  for (const it of held) lines.push(`<details><summary>${it.lang}: ${it.meta.title}</summary>`, "", it.meta.description, "", it.body.trim(), "", "</details>", "");
  return `${lines.join("\n").trim()}\n`.slice(0, 60_000);
}

export function makeReviewBranch({ contentDir, date, product, git, log = () => {} }) {
  const held = waiting(loadItems(join(contentDir, "daily")), product, date);
  if (!held.length) { log(`Nothing of ${date} waits for a person.`); return null; }
  if (held.some((i) => !i.meta.title || !i.meta.slug)) { log(`The article for ${date} has no title or slug, so it cannot be offered for review.`); return null; }
  const branch = branchOf(product, date);
  if (git("ls-remote", "--heads", "origin", branch).trim()) { log(`${branch} is there already.`); return branch; }
  git("checkout", "-q", "-b", branch);
  try {
    for (const it of held) writeFileSync(it.file, approvedText(readFileSync(it.file, "utf8"), it.meta), "utf8");
    git("add", "--", ...held.map((i) => i.file));
    git("commit", "-q", "--cleanup=verbatim", "-m", reviewMessage(held, product, date));
    git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  } finally { git("checkout", "-q", "-"); }
  log(`${held.map((i) => i.lang).join(", ")} of ${date} offered for review on ${branch}.`);
  return branch;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const contentDir = resolve(process.env.CONTENT_DIR || CONTENT_DIR);
  const git = (...args) => execFileSync("git", ["-C", contentDir, "-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com", ...args], { encoding: "utf8" });
  const log = (s) => { console.log(s); if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n`, { flag: "a" }); };
  const product = loadConfiguredProduct(process.env);
  if (!product || product.review === "none") log("This product's held articles are not offered for review.");
  else makeReviewBranch({ contentDir, date: process.env.TODAY || today(), product, git, log });
}
