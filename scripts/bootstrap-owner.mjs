#!/usr/bin/env node
// Bootstrap the hidden owner account in Cloudflare D1.
//
// Usage:
//   node scripts/bootstrap-owner.mjs <owner-email> <password-file> [--local|--remote] [--db <name>]
//
// The password is read from the file named by the second argument (a
// trailing newline is stripped). It is never printed, never passed on a
// command line, and the computed hash is never printed either: the hash
// exists only inside a short-lived temp SQL file that is deleted afterwards.
//
// Password storage must match functions/_lib/crypto.ts exactly:
//   pbkdf2$100000$<salt base64>$<hash base64>
// PBKDF2-HMAC-SHA256, 100000 iterations, 16-byte random salt, 32-byte key.
// The script runs `wrangler d1 execute <db> --local|--remote --file <temp>`
// (default database "DB", default --local). Re-running rotates the owner
// password and role in place (ON CONFLICT(email) DO UPDATE).

import { randomBytes, randomUUID, pbkdf2Sync } from "node:crypto";
import { execFile, exec } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ITERATIONS = 100000;
const SALT_BYTES = 16;
const KEY_BYTES = 32;

function usage() {
  console.log("Usage: node scripts/bootstrap-owner.mjs <owner-email> <password-file> [--local|--remote] [--db <name>]");
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Node >= 20.12 refuses to spawn .cmd shims without a shell on Windows
// (EINVAL), so on win32 the fixed wrangler arguments are quoted into one
// command line. Only values this script builds itself reach it.
const quoteArg = (a) => `"${String(a).replace(/"/g, '\\"')}"`;
const execFileAsync = (command, args, options) =>
  new Promise((resolve, reject) => {
    const done = (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    };
    if (process.platform === "win32") {
      exec([command, ...args.map(quoteArg)].join(" "), options, done);
    } else {
      execFile(command, args, options, done);
    }
  });

function wranglerCommand() {
  return process.platform === "win32" ? "npx.cmd" : "npx";
}

function parseArgs(argv) {
  let mode = "local";
  let sawLocal = false;
  let sawRemote = false;
  let db = "DB";
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--local") {
      sawLocal = true;
      mode = "local";
    } else if (arg === "--remote") {
      sawRemote = true;
      mode = "remote";
    } else if (arg === "--db") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) throw new Error("--db requires a database name.");
      db = next;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true, mode, db, positional };
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown argument: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (sawLocal && sawRemote) throw new Error("Pass only one of --local or --remote.");
  return { help: false, mode, db, positional };
}

// Best-effort discovery of the users table columns so this one-off script
// stays aligned with the D1 schema. Returns a Set of column names, or null
// when discovery is not possible (the caller then uses the canonical set).
async function discoverUserColumns(db, mode) {
  try {
    const { stdout } = await execFileAsync(
      wranglerCommand(),
      ["wrangler", "d1", "execute", db, mode === "remote" ? "--remote" : "--local", "--command", "PRAGMA table_info(users);", "--json"],
      { encoding: "utf8", timeout: 120000, maxBuffer: 1024 * 1024, windowsHide: true },
    );
    const text = String(stdout ?? "");
    const starts = [text.indexOf("["), text.indexOf("{")].filter((n) => n >= 0);
    if (starts.length === 0) return null;
    const start = Math.min(...starts);
    const parsed = JSON.parse(text.slice(start));
    const columns = new Set();
    const visit = (value) => {
      if (Array.isArray(value)) {
        for (const entry of value) visit(entry);
      } else if (value && typeof value === "object") {
        if (typeof value.name === "string" && ("cid" in value || "type" in value || "pk" in value)) {
          columns.add(value.name);
        }
        for (const entry of Object.values(value)) visit(entry);
      }
    };
    visit(parsed);
    return columns.size > 0 ? columns : null;
  } catch {
    return null;
  }
}

async function main() {
  const { help, mode, db, positional } = parseArgs(process.argv.slice(2));
  if (help) {
    usage();
    return;
  }
  if (positional.length !== 2) {
    usage();
    throw new Error("Expected exactly <owner-email> and <password-file>.");
  }
  const [rawEmail, passwordPath] = positional;
  const email = rawEmail.trim().toLowerCase();
  if (!/^[^\s@']+@[^\s@']+\.[^\s@']+$/.test(email) || email.length > 254) {
    throw new Error("Owner email is not a valid email address.");
  }

  let password;
  try {
    password = readFileSync(passwordPath, "utf8").replace(/[\r\n]+$/, "");
  } catch {
    throw new Error("Could not read the password file.");
  }
  if (password.includes("\0") || /[\r\n]/.test(password)) {
    throw new Error("Password file must contain a single password on one line.");
  }
  if (password.length < 12 || password.length > 128) {
    throw new Error("Owner password must be between 12 and 128 characters.");
  }

  const salt = randomBytes(SALT_BYTES);
  const hash = pbkdf2Sync(password, salt, ITERATIONS, KEY_BYTES, "sha256");
  const stored = `pbkdf2$${ITERATIONS}$${salt.toString("base64")}$${hash.toString("base64")}`;

  const discovered = await discoverUserColumns(db, mode);
  const pick = (candidates) => {
    if (!discovered) return candidates[0];
    for (const candidate of candidates) {
      if (discovered.has(candidate)) return candidate;
    }
    return null;
  };

  const idColumn = pick(["id", "user_id"]);
  const emailColumn = pick(["email"]);
  const passwordColumn = pick(["password_hash", "password"]);
  const roleColumn = pick(["role"]);
  const fullNameColumn = pick(["full_name", "name", "display_name"]);
  const createdColumn = pick(["created_at"]);

  if (!idColumn || !emailColumn || !passwordColumn || !roleColumn || !createdColumn) {
    throw new Error("The users table does not have the expected owner columns (id, email, password_hash, role, created_at). Align the schema or this script.");
  }

  const values = new Map();
  values.set(idColumn, randomUUID());
  values.set(emailColumn, email);
  values.set(passwordColumn, stored);
  values.set(roleColumn, "owner");
  if (fullNameColumn) values.set(fullNameColumn, "Owner");
  values.set(createdColumn, new Date().toISOString());

  const columns = [...values.keys()];
  const updates = columns
    .filter((column) => column !== idColumn && column !== emailColumn)
    .map((column) => `${column} = excluded.${column}`);
  const conflict =
    updates.length > 0
      ? ` ON CONFLICT(${emailColumn}) DO UPDATE SET ${updates.join(", ")}`
      : "";
  const sql = `INSERT INTO users (${columns.join(", ")}) VALUES (${columns.map((column) => sqlLiteral(values.get(column))).join(", ")})${conflict};\n`;

  const tempDir = mkdtempSync(join(tmpdir(), "edusphere-bootstrap-"));
  const sqlPath = join(tempDir, "bootstrap-owner.sql");
  try {
    writeFileSync(sqlPath, sql, { encoding: "utf8", mode: 0o600, flag: "w" });
    await execFileAsync(
      wranglerCommand(),
      ["wrangler", "d1", "execute", db, mode === "remote" ? "--remote" : "--local", "--file", sqlPath],
      { encoding: "utf8", timeout: 180000, windowsHide: true, stdio: "inherit" },
    );
  } catch {
    throw new Error("wrangler d1 execute failed. Check that the database exists, migrations are applied, and wrangler is logged in. The SQL file contained the password hash and has been deleted.");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  console.log("Owner bootstrap complete.");
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "Bootstrap failed.";
  console.error(`Bootstrap failed: ${message}`);
  process.exit(1);
});
