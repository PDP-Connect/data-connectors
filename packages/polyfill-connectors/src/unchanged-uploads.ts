// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Remembers what the record of each uploaded file said, so that an ordinary
 * sync uploads a file only when it is new or something in its record changed.
 * A full refresh uploads all of them again; that is how a file that the server
 * lost comes back.
 *
 * One id can stand for several records: the same picture under two names, or
 * one attachment of two messages. The server keeps the one that was sent last.
 * All of them are remembered, the last one at the end. When that one is gone,
 * the id is forgotten, so the next sync sends the others again and the server
 * does not keep a record of something that is no longer there.
 */

import { recordFingerprint } from "./fingerprint-cursor.ts";

const LENGTH = 16;

/** The key under which `toState` keeps what it knows of this id. */
export const uploadKey = (id: string): string => id.slice(0, LENGTH);

export class UnchangedUploads {
  readonly #fullRefresh: boolean;
  readonly #prior = new Map<string, readonly string[]>();
  readonly #seen = new Map<string, Set<string>>();
  readonly #sent = new Map<string, Set<string>>();

  /** `saved` is what `toState` gave in the last saved position, if any. */
  constructor(saved: unknown, collectionMode: string | undefined) {
    this.#fullRefresh = collectionMode === "full_refresh";
    if (!saved || typeof saved !== "object") {
      return;
    }
    for (const [key, value] of Object.entries(saved)) {
      if (typeof value !== "string") {
        continue;
      }
      this.#prior.set(key, value.match(/[0-9a-f]{16}/g) ?? []);
    }
  }

  /**
   * Whether this file was stored with a record that said the same. `said` is
   * what the record will say, with the digest of the content and without the
   * result of the upload.
   */
  isUnchanged(id: string, said: Record<string, unknown>): boolean {
    const key = uploadKey(id);
    const print = fingerprint(said);
    if (this.#fullRefresh || !this.#prior.get(key)?.includes(print)) {
      return false;
    }
    put(this.#seen, key, print);
    return true;
  }

  /** Call it only for a record that was sent with its file and accepted. */
  remember(id: string, said: Record<string, unknown>): void {
    put(this.#sent, uploadKey(id), fingerprint(said));
  }

  /** Holds only what this sync met, so files that are gone leave no trace. */
  toState(): Record<string, string> {
    const state: Record<string, string> = {};
    for (const key of new Set([...this.#seen.keys(), ...this.#sent.keys()])) {
      const prior = this.#prior.get(key) ?? [];
      const seen = this.#seen.get(key);
      const sent = this.#sent.get(key);
      const kept = prior.filter((print) => seen?.has(print));
      if (!sent && kept.at(-1) !== prior.at(-1)) {
        continue;
      }
      state[key] = [...kept.filter((print) => !sent?.has(print)), ...(sent ?? [])].join("");
    }
    return state;
  }
}

function fingerprint(said: Record<string, unknown>): string {
  return recordFingerprint(said).slice(0, LENGTH);
}

/** Puts `print` last, also when it was there before. */
function put(map: Map<string, Set<string>>, key: string, print: string): void {
  const prints = map.get(key) ?? new Set<string>();
  prints.delete(print);
  map.set(key, prints.add(print));
}
