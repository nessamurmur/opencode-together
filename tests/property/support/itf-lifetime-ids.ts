// Server lifetimes are opaque UUIDs. The first sighting binds each one to the model's number, in both directions.
export class LifetimeIds {
  private readonly numbers = new Map<string, number>()
  private readonly ids = new Map<number, string>()

  /**
   * Returns the model number for a server lifetime, or -1 when the pair breaks the bijection. With `rebind`, a new
   * server lifetime may take a number already bound: an empty room whose code dropped the anchor of its cursor.
   */
  bind(id: string | undefined, expected: number, rebind = false): number {
    if (!id) return 0
    const known = this.numbers.get(id)
    if (known !== undefined) return known
    if (expected <= 0 || (this.ids.has(expected) && !rebind)) return -1
    this.numbers.set(id, expected)
    this.ids.set(expected, id)
    return expected
  }
}
