import type { RequestMethod, Type } from "@nestjs/common";

/**
 * The inventory checks classification. Transaction and authorization tests
 * verify enforcement separately. Name the coordinator that owns the write,
 * the externally visible effects and the identity used on retry.
 */
export type Decision =
  { coordinator: string; effects: string; retry: string } | { exempt: string };

export function operation(
  coordinator: string,
  effects: string,
  retry: string,
): Decision {
  return { coordinator, effects, retry };
}

export function exempt(reason: string): Decision {
  return { exempt: reason };
}

export type Method<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? K : never;
}[keyof T] &
  string;

export interface Entry {
  owner: Type;
  method: string;
  source: RequestMethod | "startup" | "worker" | "guard" | "local";
  variant?: string;
}

export type Review = Entry & { decision: Decision };

type RouteGroup<T> = [RequestMethod, Decision, Method<T>, ...Method<T>[]];

/** Every listed method must exist on this controller, including inherited ones. */
export function routes<T>(
  owner: Type<T>,
  ...groups: RouteGroup<T>[]
): Review[] {
  return groups.flatMap(([source, decision, ...methods]) =>
    methods.map((method) => ({ owner, source, method, decision })),
  );
}
