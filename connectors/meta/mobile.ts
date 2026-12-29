// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "playwright";
import { readWithRetry } from "./retry.ts";
import type { AdKind, AdRecord, InstagramProfilePageUser } from "./types.ts";

/** Equality for JSON source snapshots: object key order is irrelevant. */
export function jsonEqual(left: unknown, right: unknown): boolean {
 if (Object.is(left, right)) return true;
 if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
 if (Array.isArray(left) !== Array.isArray(right)) return false;
 if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) return false;
 const keys = Object.keys(left);
 if (keys.length !== Object.keys(right).length) return false;
 return keys.every(key => Object.hasOwn(right, key) &&
  jsonEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

/** Same digest and trimming contract as the desktop parser, without Node. */
export async function buildAdRecordsWebCrypto(input: {
 adTopics: string[]; advertisers: string[];
 categories: Array<{description: string | null; name: string}>;
}): Promise<AdRecord[]> {
 const rows: Array<{kind: AdKind; name: string; description: string | null}> = [
  ...input.advertisers.map(name => ({kind: "advertiser" as const, name, description: null})),
  ...input.adTopics.map(name => ({kind: "ad_topic" as const, name, description: null})),
  ...input.categories.map(row => ({kind: "ad_category" as const, ...row})),
 ];
 const named = rows.map(row => ({...row, name: row.name.trim()})).filter(row => row.name);
 return Promise.all(named.map(async row => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${row.kind}|${row.name}`));
  const id = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("").slice(0, 32);
  return {...row, id} as AdRecord;
 }));
}

/** The web profile API takes only a username and the public web app id.
 * The caller still requires both returned id and username to match web_info.
 * Missing fields stay missing; this does not manufacture GraphQL counts.
 */
export async function fetchMobileProfileUser(
 page: Page, username: string,
 observe: (body: unknown, status: number) => void = () => {},
 delay: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<InstagramProfilePageUser | null> {
 const response = await readWithRetry(() => page.evaluate(async (name) => {
  if (location.origin !== "https://www.instagram.com") return {status: 0, body: null};
  try {
   const res = await fetch(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(name)}`, {
    credentials: "include", signal: AbortSignal.timeout(20_000),
    headers: {"x-ig-app-id": "936619743392459", "x-requested-with": "XMLHttpRequest"},
   });
   return {status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json().catch(() => null)};
  } catch { return {status: 0, retryAfter: null, body: null}; }
 }, username).catch(() => ({status: 0, retryAfter: null, body: null})), delay);
 observe(response.body, response.status);
 const body = response.body;
 if (response.status < 200 || response.status >= 300 || !body ||
  (body.status !== undefined && body.status !== "ok") || body.ok === false ||
  body.error !== undefined || body.errorCode !== undefined || body.error_code !== undefined ||
  (body.errors != null && (!Array.isArray(body.errors) || body.errors.length > 0)) ||
  body.partial === true || body.is_final === false || body.extensions?.code === "UNAUTHENTICATED" ||
  body.extensions?.partial === true || body.extensions?.is_final === false) return null;
 return body.data?.user ?? null;
}

/**
 * Opens the login form when Instagram shows its app landing page instead.
 *
 * A phone asks for the desktop site but has a touch screen, so Instagram takes
 * it for an iPad and draws "Open Instagram" above small "Log in" and "Sign up"
 * links, at the login URL too. The big button leaves for the Instagram app,
 * whose session this page cannot use. "Log in" opens the form in place.
 *
 * Runs with each login check. It looks for two seconds, because the page is
 * drawn, and starts to answer presses, after it has loaded. Only the landing
 * page matches: no field to fill in, and one button right beside "Sign up".
 */
export async function openLoginForm(page: Page): Promise<void> {
 await page.evaluate(() => {
  let looks = 0;
  const timer = setInterval(() => {
   looks += 1;
   if (looks >= 8) clearInterval(timer);
   if (location.origin !== "https://www.instagram.com" ||
    !["/", "/accounts/login/"].includes(location.pathname) ||
    document.querySelector("input:not([type=hidden])")) return;
   const buttons = document.querySelector('a[href^="/accounts/emailsignup/"]')
    ?.parentElement?.querySelectorAll<HTMLElement>(":scope > button");
   if (buttons?.length === 1) buttons[0]?.click();
  }, 250);
 });
}
