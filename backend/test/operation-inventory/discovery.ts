import { RequestMethod, type Type } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { WorkerHost } from "@nestjs/bullmq";
import { MetadataScanner, type ModulesContainer } from "@nestjs/core";
import type { Entry, Review } from "./decision";

// @nestjs/bullmq 12 does not export its metadata accessor. Check both the
// decorator and the base class so a missing decorator cannot hide a worker.
const PROCESSOR_METADATA = "bullmq:processor_metadata";

// Nest also stores factories in the metatype field. They do not have a
// service prototype from which to discover handlers.
function hasPrototype(owner: unknown): owner is Type {
  return typeof owner === "function" && owner.prototype?.constructor === owner;
}

export function discover(modules: ModulesContainer) {
  const scanner = new MetadataScanner();
  const entries: Entry[] = [];
  const services = new Set<Type>();
  const guards = new Set<Type>();
  for (const module of modules.values()) {
    for (const { metatype: owner } of module.controllers.values()) {
      if (!hasPrototype(owner))
        throw new Error("Missing controller class in " + module.name);
      for (const method of scanner.getAllMethodNames(owner.prototype)) {
        const handler = owner.prototype[method];
        if (!Reflect.hasMetadata(PATH_METADATA, handler)) continue;
        const source = Reflect.getMetadata(METHOD_METADATA, handler);
        if (typeof source !== "number") {
          throw new Error("Missing HTTP verb for " + owner.name + "." + method);
        }
        entries.push({ owner, method, source });
      }
    }
    // Global guards are providers. Nest stores per-route guard classes as
    // injectables in every module that uses them.
    for (const { metatype: owner } of [
      ...module.providers.values(),
      ...module.injectables.values(),
    ]) {
      if (
        hasPrototype(owner) &&
        typeof owner.prototype.canActivate === "function"
      )
        guards.add(owner);
    }
    for (const { metatype: owner } of [
      ...module.providers.values(),
      ...module.controllers.values(),
    ]) {
      if (!hasPrototype(owner)) continue;
      services.add(owner);
      for (const method of ["onModuleInit", "onApplicationBootstrap"]) {
        if (typeof owner.prototype[method] === "function") {
          entries.push({ owner, method, source: "startup" });
        }
      }
      const queue = Reflect.getMetadata(PROCESSOR_METADATA, owner);
      if (queue || owner.prototype instanceof WorkerHost) {
        if (
          !(owner.prototype instanceof WorkerHost) ||
          !queue?.name ||
          typeof owner.prototype.process !== "function"
        ) {
          throw new Error("Invalid BullMQ processor " + owner.name);
        }
        entries.push({
          owner,
          method: "process",
          source: "worker",
          variant: queue.name,
        });
      }
    }
  }
  for (const owner of guards)
    entries.push({ owner, method: "canActivate", source: "guard" });
  return { entries, services };
}

function matches(left: Entry, right: Entry) {
  return (
    left.owner === right.owner &&
    left.method === right.method &&
    left.source === right.source &&
    left.variant === right.variant
  );
}

function label(entry: Entry) {
  const source =
    typeof entry.source === "number"
      ? RequestMethod[entry.source]
      : entry.source;
  return [source, entry.variant, entry.owner.name + "." + entry.method]
    .filter(Boolean)
    .join(" ");
}

export function discrepancies(entries: Entry[], reviews: Review[]): string[] {
  const issues: string[] = [];
  for (const entry of entries) {
    const count = reviews.filter((row) => matches(row, entry)).length;
    if (count === 0) issues.push("Unclassified " + label(entry));
    if (count > 1) issues.push("Duplicate review for " + label(entry));
  }
  for (const row of reviews) {
    const count = entries.filter((entry) => matches(row, entry)).length;
    if (count === 0) issues.push("Unregistered " + label(row));
    if (count > 1) issues.push("Duplicate registration for " + label(row));
    if (Object.values(row.decision).some((value) => !value.trim())) {
      issues.push("Incomplete review for " + label(row));
    }
  }
  return issues.sort();
}
