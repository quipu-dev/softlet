/**
 * Which key a profile uses.
 *
 * A profile names an environment variable; the value comes from the process
 * environment first, then from `credentials.env` beside the machine config. The
 * named variable is the only one consulted: a tokenhub profile must never fall
 * back to the official key just because it happens to be present.
 */
import { readFileSync } from "node:fs";
import type { ModelProfile } from "@softlet/planner";
import { credentialsFile } from "./machine.js";

export type CredentialSource = "env" | "file" | "none";

export type Credential = {
  status: "configured" | "missing";
  source: CredentialSource;
  name?: string;
  /** Present only inside the host; never serialized to the browser. */
  value?: string;
  message?: string;
};

const OFFICIAL_URL = "https://api.deepseek.com";

function normalized(baseURL: string): string {
  return baseURL.trim().replace(/\/+$/, "");
}

/** The key a profile asks for; the legacy name applies to the official route only. */
export function credentialName(profile: Pick<ModelProfile, "apiKeyEnv" | "baseURL">): string | undefined {
  if (profile.apiKeyEnv !== undefined && profile.apiKeyEnv !== "") return profile.apiKeyEnv;
  return normalized(profile.baseURL) === OFFICIAL_URL ? "DEEPSEEK_API_KEY" : undefined;
}

/** Read one key from a dotenv-shaped file; comments and blank lines are skipped. */
export function readCredentialFile(file: string): Map<string, string> {
  const values = new Map<string, string>();
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return values;
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    const name = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim();
    if (name !== "" && value !== "") values.set(name, value);
  }
  return values;
}

export function resolveCredential(profile: Pick<ModelProfile, "apiKeyEnv" | "baseURL">, home?: string): Credential {
  const name = credentialName(profile);
  if (name === undefined) {
    return {
      status: "missing",
      source: "none",
      message: "非官方端点必须声明 apiKeyEnv（密钥变量名）"
    };
  }

  const fromEnv = process.env[name];
  if (typeof fromEnv === "string" && fromEnv !== "") {
    return { status: "configured", source: "env", name, value: fromEnv };
  }

  const file = credentialsFile(home);
  const fromFile = readCredentialFile(file).get(name);
  if (fromFile !== undefined) {
    return { status: "configured", source: "file", name, value: fromFile };
  }

  return {
    status: "missing",
    source: "none",
    name,
    message: `缺少密钥 ${name}（可写入 ${file}，或导出同名环境变量）`
  };
}

