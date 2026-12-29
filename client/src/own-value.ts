/** Ids and names from others are keys of plain objects here. `constructor` or `__proto__` must not find what every object has. */
export function ownValue<T>(values: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return values !== undefined && Object.hasOwn(values, key) ? values[key] : undefined;
}
