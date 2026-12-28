/** An object without inherited members: a key like `constructor` is only found if it was added. */
export function createRecord<T>(): Record<string, T> {
  return Object.create(null);
}
