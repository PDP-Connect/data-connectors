// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { generate } from "./generate-subjects.mjs";

const baseDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(baseDir, "../..");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
const safeKey = /^[a-z0-9][a-z0-9-]*$/u;
const sourceBase = "https://ghcr.io/v2/pdp-connect/connector";

export function projectKit(declaration, parameters, subject) {
  const { name, version, digest } = subject;
  if (!safeKey.test(name) || subject.about?.name !== name || subject.about?.version !== version ||
      subject.url !== `${sourceBase}/${name}/blobs/${digest}` || !/^sha256:[a-f0-9]{64}$/u.test(digest)) {
    throw new Error("Subject identity is not bound to a published connector artifact");
  }
  const { collect, ...rest } = parameters;
  const runs = (collect?.runs ?? []).filter((run) => run.declaration === name);
  const measuresCollection = declaration.roles.includes("collection-runtime") && runs.length > 0;
  return {
    declaration: {
      ...declaration,
      product: { ...declaration.product, name, version },
      roles: declaration.roles.filter((role) => role !== "collection-runtime" || measuresCollection),
    },
    parameters: {
      ...rest, subject: { ...parameters.subject, id: name }, subjects: [subject],
      launcher: {
        ...parameters.launcher,
        verbs: parameters.launcher.verbs.filter((verb) => verb !== "collect" || measuresCollection),
      },
      ...(measuresCollection && { collect: { ...collect, runs } }),
    },
  };
}

function generatedKit(out, subject, baseDeclaration, parameters) {
  const kit = projectKit(baseDeclaration, parameters, subject);
  const dir = join(out, subject.name);
  mkdirSync(dir);
  write(join(dir, "declaration.json"), kit.declaration);
  write(join(dir, "parameters.json"), kit.parameters);
  for (const file of ["launch", "generated-kit.test.mjs"]) cpSync(join(baseDir, file), join(dir, file));
  chmodSync(join(dir, "launch"), 0o755);
  for (const { inputs } of kit.parameters.collect?.runs ?? []) {
    if (typeof inputs !== "string" || !/^fixtures\/[a-z0-9][a-z0-9-]*$/u.test(inputs)) {
      throw new Error("Expected a named local fixture directory");
    }
    mkdirSync(dirname(join(dir, inputs)), { recursive: true });
    cpSync(join(baseDir, inputs), join(dir, inputs), { recursive: true });
  }
  // The suite records the SHA-256 of these exact declaration bytes, including product.version.
  const declarationDigest = "sha256:" + createHash("sha256").update(readFileSync(join(dir, "declaration.json"))).digest("hex");
  return { name: subject.name, version: subject.version, digest: subject.digest, declarationDigest,
    suite: kit.parameters.subject.pins.suite, collects: !!kit.parameters.collect };
}

function main([destination, connector, ...extra]) {
  if (!destination || extra.length) throw new Error("usage: generate-kits.mjs OUT [CONNECTOR]");
  const out = resolve(destination);
  const fromRepo = relative(repo, out);
  if (!isAbsolute(fromRepo) && fromRepo !== ".." && !fromRepo.startsWith(".." + sep)) {
    throw new Error("Generate kits outside the product checkout");
  }
  const { current, subjects, problems, parameters, unpublished } = generate();
  if (!isDeepStrictEqual(subjects, current)) throw new Error("First regenerate the committed published subject inventory");
  if (!subjects.length || new Set(subjects.map(({ name }) => name)).size !== subjects.length) {
    throw new Error("Expected a nonempty inventory of unique connector subjects");
  }
  if (problems.unknown.some((name) => !subjects.some((subject) => subject.name === name)) ||
      problems.invalid.some(({ connector_key }) => !subjects.some((subject) => subject.name === connector_key))) {
    throw new Error("A published connector has no usable committed subject");
  }
  const selected = connector ? subjects.filter(({ name }) => name === connector) : subjects;
  if (!selected.length) throw new Error("No published subject for the requested connector");
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length) throw new Error("Generated kit destination is not empty");
  const declaration = read(join(baseDir, "declaration.json"));
  const connectors = selected.map((subject) => generatedKit(out, subject, declaration, parameters));
  const batches = Array.from({ length: Math.min(6, connectors.length) }, () => []);
  connectors.forEach(({ name }, i) => batches[i % batches.length].push(name));
  write(join(out, "plan.json"), { connectors, batches, problems, unpublished });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
