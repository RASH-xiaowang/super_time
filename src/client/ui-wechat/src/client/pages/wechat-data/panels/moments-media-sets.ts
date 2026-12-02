/**
 * 朋友圈媒体层的两份有界容器（FIFO 上界 Set / Map）。
 *
 * @module moments-media-sets
 */

/**
 * FIFO 上界 Set：重复 add 会移到队尾，超限优先淘汰最老的非保护项。
 * 保护项用于队列中、请求中或等待重试的媒体键，避免 fetched 表先把自己仍在处理的键淘汰。
 */
export class BoundedMediaSet<T> extends Set<T> {
  constructor(
    private readonly max: number,
    private readonly protectedValues?: () => ReadonlySet<T> | undefined,
  ) {
    super()
  }

  override add(value: T): this {
    this.delete(value)
    super.add(value)
    while (this.size > this.max) {
      const protectedSet = this.protectedValues?.()
      let victim: T | undefined
      let found = false
      for (const candidate of this) {
        if (!protectedSet?.has(candidate)) {
          victim = candidate
          found = true
          break
        }
      }
      if (!found) break
      this.delete(victim as T)
    }
    return this
  }
}

/** FIFO 上界 Map；媒体键重复登记时移动到队尾，避免正在渲染的键先被淘汰。 */
export class BoundedMediaMap<K, V> extends Map<K, V> {
  constructor(private readonly max: number) {
    super()
  }

  override set(key: K, value: V): this {
    this.delete(key)
    super.set(key, value)
    while (this.size > this.max) {
      const oldest = this.keys().next().value
      if (oldest === undefined) break
      this.delete(oldest)
    }
    return this
  }
}
