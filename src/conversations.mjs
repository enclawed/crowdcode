// Conversations: an interactive session's messages, saved after each task so
// `crowdcode --continue` (the latest for this project) or `--resume ID` picks
// it up again. Kept under the private state directory (0600), which no tool
// call of the agent can read; images, audio and video are not kept (a note
// stands in for each). `--no-keep-session` saves nothing. The newest 100 are
// kept.

import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./lifecycle.mjs";
import { ensurePrivateDir } from "./state.mjs";

export const CONVERSATION_SCHEMA = "crowdcode-conversation-v1";
const ID = /^[0-9a-f-]{8,64}$/;
const KEEP = 100;

const dirOf = (stateDir) => ensurePrivateDir(path.join(stateDir, "conversations"));

/** Messages without media bytes. */
function textOnly(messages) {
  return messages.map((m) =>
    Array.isArray(m.content)
      ? { ...m, content: m.content.map((p) => (p?.type === "text" ? p : { type: "text", text: `[${String(p?.type ?? "media").replace(/_url$|^input_/, "")} from an earlier session: not kept]` })) }
      : m,
  );
}

/** Save (or update) a conversation. */
export function saveConversation(stateDir, { id, projectDir, model, title, messages, textMode = false, created = null }) {
  if (!ID.test(id)) {
    throw new Error(`not a conversation id: ${id}`);
  }
  const now = new Date().toISOString();
  const record = { schema: CONVERSATION_SCHEMA, id, project_dir: projectDir, model, title: String(title ?? "").slice(0, 120), created: created ?? now, updated: now, text_mode: textMode, messages: textOnly(messages) };
  writeFileAtomic(path.join(dirOf(stateDir), `${id}.json`), `${JSON.stringify(record)}\n`, 0o600);
  return record;
}

export function loadConversation(stateDir, id) {
  if (!ID.test(id)) {
    throw new Error(`not a conversation id: ${id}`);
  }
  const r = JSON.parse(fs.readFileSync(path.join(dirOf(stateDir), `${id}.json`), "utf8"));
  if (r?.schema !== CONVERSATION_SCHEMA || !Array.isArray(r.messages)) {
    throw new Error(`${id} is not a CrowdCode™ conversation`);
  }
  return r;
}

/** Every conversation, newest first: [{ id, project_dir, model, title, updated, count }]. */
export function listConversations(stateDir) {
  const dir = dirOf(stateDir);
  const out = [];
  for (const n of fs.readdirSync(dir)) {
    if (!n.endsWith(".json")) {
      continue;
    }
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      if (r?.schema === CONVERSATION_SCHEMA) {
        out.push({ id: r.id, project_dir: r.project_dir, model: r.model, title: r.title, updated: r.updated, count: r.messages.length });
      }
    } catch {
      // a damaged file: not listed
    }
  }
  return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

/** The newest conversation of a project, or null. */
export function latestConversation(stateDir, projectDir) {
  return listConversations(stateDir).find((c) => c.project_dir === projectDir) ?? null;
}

/** Keep the newest `keep` conversations. */
export function pruneConversations(stateDir, keep = KEEP) {
  for (const c of listConversations(stateDir).slice(keep)) {
    fs.rmSync(path.join(dirOf(stateDir), `${c.id}.json`), { force: true });
  }
}
