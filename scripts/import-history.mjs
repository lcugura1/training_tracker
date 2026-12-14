#!/usr/bin/env node
/*
 * Jednokratni uvoz povijesti treninga u profil (Netlify Blobs, store "profiles").
 * Server kroz API ne prima datume starije od EDIT_WINDOW_MONTHS, pa stara
 * povijest ide izravno u blob, preko Netlify CLI-ja (koristi tvoju prijavu).
 *
 *   node scripts/import-history.mjs --user <ime> --file <popis.txt>          # suho
 *   node scripts/import-history.mjs --user <ime> --file <popis.txt> --write  # upiše
 *
 * Suho pokretanje samo ispiše što bi upisao; --write prije upisa spremi backup.
 * Popis drži izvan repozitorija (scripts/history-*.txt je u .gitignore).
 * Pokreće se iz korijena repozitorija povezanog sa siteom (`netlify link`).
 *
 * Datumi s popisa pregaze postojeće zapise za isti dan; ostali dani ostaju.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const WRITE = args.includes("--write");
const USER = opt("--user");
const FILE = opt("--file");
if (!USER || !FILE) {
  console.error("Upotreba: node scripts/import-history.mjs --user <ime> --file <popis.txt> [--write]");
  process.exit(1);
}
const STORE = "profiles";

/** Mora odgovarati TRAINING_TYPES u src/lib/trainings.ts i profile.mts. */
const KNOWN = new Set([
  "ruke", "noge", "leda", "prsa", "ramena", "core", "push", "pull", "upper",
  "cali_prsa", "cali_leda", "trcanje", "plivanje", "boks", "ket", "fullbody",
]);

/** Opis s popisa → tipovi u aplikaciji. Redoslijed pravila je bitan. */
function mapLabel(raw) {
  const l = raw
    .toLowerCase()
    .replace(/đ/g, "d")
    .replace(/š/g, "s")
    .replace(/\s+w\/.*$/, "") // "pull w/ Bruno" → "pull"
    .trim();

  if (/swim|bazen/.test(l)) return ["plivanje"];
  if (/boks/.test(l)) return ["boks"];
  if (/sklek|pushups|push @home/.test(l)) return ["cali_prsa"];
  if (/legs|noge|lower/.test(l)) return ["noge"];
  if (/arms/.test(l)) return ["ruke"];

  // Calisthenics: street, šipke, gym cali.
  if (/^(street|sipke)\b|cali/.test(l)) {
    if (/prsa|push/.test(l)) return ["cali_prsa"];
    if (/leda|pull/.test(l)) return ["cali_leda"];
    return ["cali_prsa", "cali_leda"];
  }

  // Gym: upper 1/2/3, upper A/B, gym push/pull/upper.
  if (/push/.test(l)) return ["push"];
  if (/pull/.test(l)) return ["pull"];
  if (/upper/.test(l)) return ["upper"];

  return null;
}

function parse(text) {
  const entries = {};
  const notes = [];
  let year = null;
  let month = null;

  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const lineNo = i + 1;
    const header = line.match(/^\s*(\d{1,2})\s+mjesec\s+(\d{4})\.?\s*$/i);
    if (header) {
      month = Number(header[1]);
      year = Number(header[2]);
      continue;
    }

    const row = line.match(/^\s*(\d{1,2})\.(\d{1,2})\.*\s+(.+?)\s*$/);
    if (!row) {
      if (line.trim()) notes.push(`preskačem red ${lineNo}: "${line.trim()}"`);
      continue;
    }
    if (!year) throw new Error(`Red ${lineNo}: datum prije zaglavlja mjeseca.`);

    const day = Number(row[1]);
    let m = Number(row[2]);
    // Zaglavlje mjeseca je pouzdanije od tipfelera u retku (npr. "4.11." pod prosincem).
    if (m !== month) {
      notes.push(`red ${lineNo}: "${line.trim()}" je pod ${month}. mjesecem — uzimam ${day}.${month}.`);
      m = month;
    }

    const date = `${year}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const d = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) {
      throw new Error(`Red ${lineNo}: nepostojeći datum ${date}.`);
    }

    const types = mapLabel(row[3]);
    if (!types) throw new Error(`Red ${lineNo}: ne znam što je "${row[3]}".`);
    if (entries[date]) throw new Error(`Red ${lineNo}: ${date} se pojavljuje dvaput.`);
    entries[date] = types;
  }
  return { entries, notes };
}

function netlify(...cliArgs) {
  return execFileSync("npx", ["netlify", ...cliArgs], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

const { entries, notes } = parse(readFileSync(FILE, "utf8"));
for (const n of notes) console.log(`ℹ️  ${n}`);

const dates = Object.keys(entries).sort();
const perType = {};
for (const types of Object.values(entries)) {
  for (const t of types) perType[t] = (perType[t] ?? 0) + 1;
}
console.log(`\n${dates.length} dana, ${dates[0]} → ${dates.at(-1)}`);
console.log(perType);

if (!WRITE) {
  for (const d of dates) console.log(`${d}  ${entries[d].join(" + ")}`);
  console.log("\nSuho pokretanje — ništa nije upisano. Za upis dodaj --write.");
  process.exit(0);
}

const backupDir = ".netlify";
if (!existsSync(backupDir)) mkdirSync(backupDir);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const backupPath = join(backupDir, `backup-${USER}-${stamp}.json`);
netlify("blobs:get", STORE, USER, "-O", backupPath);
if (!existsSync(backupPath)) {
  throw new Error(`Profil "${USER}" ne postoji — prvo se prijavi u aplikaciju.`);
}
console.log(`\n💾 Backup: ${backupPath}`);

const profile = JSON.parse(readFileSync(backupPath, "utf8"));
const before = profile.entries ?? {};
let overwritten = 0;
for (const [date, value] of Object.entries(before)) {
  const old = Array.isArray(value) ? value : [value];
  if (entries[date] && old.join() !== entries[date].join()) {
    overwritten++;
    console.log(`↺ ${date}: ${old.join(" + ")} → ${entries[date].join(" + ")}`);
  }
  const unknown = old.filter((t) => !KNOWN.has(t));
  if (unknown.length && !entries[date]) {
    console.log(`⚠️  ${date} ima tip koji više ne postoji (${unknown.join(", ")}) — aplikacija ga neće prikazati.`);
  }
}

profile.entries = { ...before, ...entries };
const outPath = join(backupDir, `import-${USER}-${stamp}.json`);
writeFileSync(outPath, JSON.stringify(profile));
netlify("blobs:set", STORE, USER, "-i", outPath, "--force");

console.log(
  `\n✅ Upisano: ${dates.length} dana s popisa (${overwritten} promijenjeno), ` +
    `ukupno ${Object.keys(profile.entries).length} dana u profilu.`,
);
